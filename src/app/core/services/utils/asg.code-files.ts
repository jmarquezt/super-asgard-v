import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

/**
 * Utilidades para importar/exportar el código del editor a ficheros y para autoguardar el espacio de
 * trabajo (pestañas, código y breakpoints) en localStorage. Son funciones puras, sin dependencias de
 * Monaco ni de Angular, para poder probarlas de forma aislada.
 */

/** Un módulo de código tal y como se importa, exporta o persiste (una pestaña del editor). */
export interface CodeModule {
  name: string;
  source: string;
  /** Líneas locales (base 1) con breakpoint. Solo se persisten en localStorage, no en los ficheros. */
  breakpoints?: number[];
}

/** Estado del editor que se autoguarda en localStorage. */
export interface Workspace {
  version: 1;
  activeTab: number;
  modules: CodeModule[];
}

export type ImportErrorReason = 'EXTENSION' | 'TOO_LARGE' | 'BINARY' | 'INVALID_ZIP' | 'EMPTY_ZIP' | 'TOO_MANY';

export interface ImportError {
  file: string;
  reason: ImportErrorReason;
}

export interface ImportResult {
  modules: CodeModule[];
  errors: ImportError[];
}

export const CODE_FILE_EXTENSIONS = ['.asg', '.s', '.asm', '.txt'];
export const ZIP_EXTENSION = '.zip';
/** Valor para el atributo `accept` del <input type="file">. */
export const IMPORT_ACCEPT = [...CODE_FILE_EXTENSIONS, ZIP_EXTENSION].join(',');
/** Tamaño máximo de un fichero de código (también de cada entrada de un zip, ya descomprimida). */
export const MAX_FILE_SIZE = 512 * 1024;
/** Tamaño máximo de un .zip importado. */
export const MAX_ZIP_SIZE = 5 * 1024 * 1024;
/** Número máximo de módulos que se aceptan en una sola importación. */
export const MAX_IMPORTED_MODULES = 32;
export const DEFAULT_EXTENSION = '.asg';
export const PROJECT_ZIP_NAME = 'asg-proyecto.zip';
export const WORKSPACE_STORAGE_KEY = 'asg_workspace';

/** Quita el BOM y unifica los saltos de línea a \n, para que números de línea y breakpoints cuadren. */
export function normalizeSource(text: string): string {
  return text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

/** Heurística sencilla: un fichero de texto no contiene bytes nulos. */
export function isProbablyBinary(text: string): boolean {
  return text.includes('\u0000');
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

export function hasCodeExtension(name: string): boolean {
  return CODE_FILE_EXTENSIONS.includes(extensionOf(name));
}

export function isZipFile(name: string): boolean {
  return extensionOf(name) === ZIP_EXTENSION;
}

/**
 * Deja solo el nombre base del fichero (sin rutas, p. ej. de entradas de un zip), sin caracteres no
 * válidos en Windows y con extensión de código. Si queda vacío se usa `modulo.asg`.
 */
export function sanitizeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  let clean = base.replace(/[<>:"|?*\u0000-\u001f]/g, '').trim();
  if (!clean || clean === '.' || clean === '..') clean = 'modulo';
  return hasCodeExtension(clean) ? clean : clean + DEFAULT_EXTENSION;
}

/** Devuelve `name` o, si ya existe (sin distinguir mayúsculas), `base (2).ext`, `base (3).ext`... */
export function uniqueName(name: string, existing: Iterable<string>): string {
  const taken = new Set([...existing].map(n => n.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;

  const ext = extensionOf(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  for (let i = 2; ; i++) {
    const candidate = `${base} (${i})${ext}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/** Empaqueta los módulos en un zip (un fichero por módulo, con nombres únicos). */
export function buildProjectZip(modules: CodeModule[]): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  const used: string[] = [];
  for (const module of modules) {
    const name = uniqueName(sanitizeFileName(module.name), used);
    used.push(name);
    entries[name] = strToU8(module.source);
  }
  return zipSync(entries, { level: 6 });
}

/** Valida un texto ya leído y lo añade al resultado como módulo, o como error. */
function addTextModule(result: ImportResult, fileName: string, text: string): void {
  if (isProbablyBinary(text)) {
    result.errors.push({ file: fileName, reason: 'BINARY' });
    return;
  }
  result.modules.push({ name: sanitizeFileName(fileName), source: normalizeSource(text) });
}

function readZip(result: ImportResult, fileName: string, data: Uint8Array): void {
  let entries: Record<string, Uint8Array>;
  const skipped: ImportError[] = [];
  try {
    entries = unzipSync(data, {
      filter: entry => {
        if (entry.name.endsWith('/')) return false; // directorios
        const base = entry.name.split('/').pop() ?? '';
        // Ficheros ocultos y metadatos que añaden algunos compresores (p. ej. __MACOSX/._main.asg)
        if (base.startsWith('.') || entry.name.startsWith('__MACOSX/')) return false;
        if (!hasCodeExtension(base)) return false;
        if (entry.originalSize > MAX_FILE_SIZE) {
          skipped.push({ file: `${fileName}/${entry.name}`, reason: 'TOO_LARGE' });
          return false;
        }
        return true;
      },
    });
  } catch {
    result.errors.push({ file: fileName, reason: 'INVALID_ZIP' });
    return;
  }

  result.errors.push(...skipped);
  const names = Object.keys(entries).sort((a, b) => a.localeCompare(b));
  if (names.length === 0) {
    if (skipped.length === 0) result.errors.push({ file: fileName, reason: 'EMPTY_ZIP' });
    return;
  }
  for (const name of names) {
    addTextModule(result, name, strFromU8(entries[name]));
  }
}

/**
 * Lee los ficheros seleccionados (o soltados) por el usuario: ficheros de código sueltos y/o zips
 * con varios módulos. Los ficheros no válidos no interrumpen la importación de los demás.
 */
export async function readCodeFiles(files: Iterable<File>): Promise<ImportResult> {
  const result: ImportResult = { modules: [], errors: [] };

  for (const file of files) {
    if (isZipFile(file.name)) {
      if (file.size > MAX_ZIP_SIZE) {
        result.errors.push({ file: file.name, reason: 'TOO_LARGE' });
        continue;
      }
      readZip(result, file.name, new Uint8Array(await file.arrayBuffer()));
    } else if (!hasCodeExtension(file.name)) {
      result.errors.push({ file: file.name, reason: 'EXTENSION' });
    } else if (file.size > MAX_FILE_SIZE) {
      result.errors.push({ file: file.name, reason: 'TOO_LARGE' });
    } else {
      addTextModule(result, file.name, await file.text());
    }
  }

  if (result.modules.length > MAX_IMPORTED_MODULES) {
    result.errors.push({ file: `${result.modules.length}`, reason: 'TOO_MANY' });
    result.modules = result.modules.slice(0, MAX_IMPORTED_MODULES);
  }
  return result;
}

/** Descarga `data` como fichero mediante un enlace temporal. */
export function downloadFile(data: BlobPart, fileName: string, mimeType: string): void {
  const url = URL.createObjectURL(new Blob([data], { type: mimeType }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Se libera en diferido: algunos navegadores aún no han empezado la descarga al volver de click()
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Guarda el espacio de trabajo. Devuelve false si el navegador no lo permite (cuota, modo privado...). */
export function saveWorkspace(workspace: Workspace, storage: Storage = localStorage): boolean {
  try {
    storage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(workspace));
    return true;
  } catch {
    return false;
  }
}

/** Recupera el espacio de trabajo guardado, o null si no hay ninguno o no es válido. */
export function loadWorkspace(storage: Storage = localStorage): Workspace | null {
  let parsed: any;
  try {
    const raw = storage.getItem(WORKSPACE_STORAGE_KEY);
    if (!raw) return null;
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.modules) || parsed.modules.length === 0) {
    return null;
  }

  const modules: CodeModule[] = [];
  const names: string[] = [];
  for (const m of parsed.modules) {
    if (!m || typeof m.name !== 'string' || typeof m.source !== 'string') return null;
    const name = uniqueName(sanitizeFileName(m.name), names);
    names.push(name);
    const breakpoints = Array.isArray(m.breakpoints)
      ? m.breakpoints.filter((line: unknown) => Number.isInteger(line) && (line as number) > 0)
      : [];
    modules.push({ name, source: normalizeSource(m.source), breakpoints });
  }

  const activeTab = Number.isInteger(parsed.activeTab)
    ? Math.min(Math.max(parsed.activeTab, 0), modules.length - 1)
    : 0;
  return { version: 1, activeTab, modules };
}
