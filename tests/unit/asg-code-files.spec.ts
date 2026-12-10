import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import {
  IMPORT_ACCEPT,
  MAX_FILE_SIZE,
  MAX_IMPORTED_MODULES,
  WORKSPACE_STORAGE_KEY,
  buildProjectZip,
  hasCodeExtension,
  isProbablyBinary,
  loadWorkspace,
  normalizeSource,
  readCodeFiles,
  sanitizeFileName,
  saveWorkspace,
  uniqueName,
} from '../../src/app/core/services/utils/asg.code-files';

function textFile(name: string, content: string): File {
  return new File([content], name, { type: 'text/plain' });
}

function zipFile(name: string, entries: Record<string, string>): File {
  const data: Record<string, Uint8Array> = {};
  for (const [entry, content] of Object.entries(entries)) data[entry] = strToU8(content);
  return new File([zipSync(data).slice().buffer as ArrayBuffer], name, { type: 'application/zip' });
}

describe('asg.code-files', () => {
  describe('normalizeSource', () => {
    it('unifica CRLF y CR a LF y quita el BOM', () => {
      expect(normalizeSource('\uFEFFADDI R1, R0, #1\r\nNOP\rHALT\n')).toBe('ADDI R1, R0, #1\nNOP\nHALT\n');
    });
  });

  describe('isProbablyBinary', () => {
    it('detecta bytes nulos', () => {
      expect(isProbablyBinary('abc\u0000def')).toBe(true);
      expect(isProbablyBinary('ADDI R1, R0, #1')).toBe(false);
    });
  });

  describe('hasCodeExtension', () => {
    it('acepta las extensiones de código sin distinguir mayúsculas', () => {
      expect(hasCodeExtension('main.asg')).toBe(true);
      expect(hasCodeExtension('MAIN.ASM')).toBe(true);
      expect(hasCodeExtension('prog.s')).toBe(true);
      expect(hasCodeExtension('notas.txt')).toBe(true);
      expect(hasCodeExtension('foto.png')).toBe(false);
      expect(hasCodeExtension('asg')).toBe(false);
    });

    it('IMPORT_ACCEPT incluye las extensiones de código y .zip', () => {
      expect(IMPORT_ACCEPT).toBe('.asg,.s,.asm,.txt,.zip');
    });
  });

  describe('sanitizeFileName', () => {
    it('quita rutas y caracteres no válidos', () => {
      expect(sanitizeFileName('carpeta/sub/main.asg')).toBe('main.asg');
      expect(sanitizeFileName('C:\\temp\\main.asg')).toBe('main.asg');
      expect(sanitizeFileName('ma:in?.asg')).toBe('main.asg');
    });

    it('añade .asg si no tiene extensión de código', () => {
      expect(sanitizeFileName('programa')).toBe('programa.asg');
      expect(sanitizeFileName('datos.bin')).toBe('datos.bin.asg');
    });

    it('usa un nombre por defecto si queda vacío', () => {
      expect(sanitizeFileName('')).toBe('modulo.asg');
      expect(sanitizeFileName('  ')).toBe('modulo.asg');
      expect(sanitizeFileName('..')).toBe('modulo.asg');
    });
  });

  describe('uniqueName', () => {
    it('devuelve el mismo nombre si está libre', () => {
      expect(uniqueName('main.asg', ['otro.asg'])).toBe('main.asg');
    });

    it('añade un sufijo numérico si ya existe (sin distinguir mayúsculas)', () => {
      expect(uniqueName('main.asg', ['MAIN.asg'])).toBe('main (2).asg');
      expect(uniqueName('main.asg', ['main.asg', 'main (2).asg'])).toBe('main (3).asg');
    });
  });

  describe('buildProjectZip', () => {
    it('crea un fichero por módulo con nombres únicos', () => {
      const zip = buildProjectZip([
        { name: 'main.asg', source: 'NOP' },
        { name: 'main.asg', source: 'HALT' },
        { name: 'lib', source: '.data' },
      ]);
      const entries = unzipSync(zip);
      expect(Object.keys(entries).sort()).toEqual(['lib.asg', 'main (2).asg', 'main.asg']);
      expect(strFromU8(entries['main.asg'])).toBe('NOP');
      expect(strFromU8(entries['main (2).asg'])).toBe('HALT');
      expect(strFromU8(entries['lib.asg'])).toBe('.data');
    });
  });

  describe('readCodeFiles', () => {
    it('lee ficheros de código sueltos y normaliza su contenido', async () => {
      const result = await readCodeFiles([textFile('a.asg', 'NOP\r\nHALT'), textFile('b.s', 'ADD R1, R2, R3')]);
      expect(result.errors).toEqual([]);
      expect(result.modules).toEqual([
        { name: 'a.asg', source: 'NOP\nHALT' },
        { name: 'b.s', source: 'ADD R1, R2, R3' },
      ]);
    });

    it('rechaza extensiones no admitidas, binarios y ficheros demasiado grandes', async () => {
      const big = textFile('big.asg', 'x'.repeat(MAX_FILE_SIZE + 1));
      const result = await readCodeFiles([
        textFile('foto.png', 'png'),
        textFile('bin.asg', 'a\u0000b'),
        big,
        textFile('ok.asg', 'NOP'),
      ]);
      expect(result.modules.map(m => m.name)).toEqual(['ok.asg']);
      expect(result.errors).toEqual([
        { file: 'foto.png', reason: 'EXTENSION' },
        { file: 'bin.asg', reason: 'BINARY' },
        { file: 'big.asg', reason: 'TOO_LARGE' },
      ]);
    });

    it('extrae los módulos de un zip en orden alfabético, ignorando lo que no es código', async () => {
      const zip = zipFile('proyecto.zip', {
        'src/b.asg': 'HALT',
        'a.asg': 'NOP',
        'LEEME.md': '# no es código',
        '__MACOSX/._a.asg': 'basura',
        '.oculto.asg': 'basura',
      });
      const result = await readCodeFiles([zip]);
      expect(result.errors).toEqual([]);
      expect(result.modules).toEqual([
        { name: 'a.asg', source: 'NOP' },
        { name: 'b.asg', source: 'HALT' },
      ]);
    });

    it('un zip exportado se puede volver a importar tal cual', async () => {
      const modules = [{ name: 'main.asg', source: 'NOP' }, { name: 'lib.asg', source: 'HALT' }];
      const file = new File([buildProjectZip(modules).slice().buffer as ArrayBuffer], 'asg-proyecto.zip');
      const result = await readCodeFiles([file]);
      expect(result.modules.sort((a, b) => a.name.localeCompare(b.name))).toEqual(
        [...modules].sort((a, b) => a.name.localeCompare(b.name)),
      );
    });

    it('informa de zips dañados o sin ficheros de código', async () => {
      const result = await readCodeFiles([
        textFile('roto.zip', 'esto no es un zip'),
        zipFile('vacio.zip', { 'LEEME.md': 'nada' }),
      ]);
      expect(result.modules).toEqual([]);
      expect(result.errors).toEqual([
        { file: 'roto.zip', reason: 'INVALID_ZIP' },
        { file: 'vacio.zip', reason: 'EMPTY_ZIP' },
      ]);
    });

    it('limita el número de módulos importados', async () => {
      const files = Array.from({ length: MAX_IMPORTED_MODULES + 3 }, (_, i) => textFile(`m${i}.asg`, 'NOP'));
      const result = await readCodeFiles(files);
      expect(result.modules).toHaveLength(MAX_IMPORTED_MODULES);
      expect(result.errors).toEqual([{ file: `${MAX_IMPORTED_MODULES + 3}`, reason: 'TOO_MANY' }]);
    });
  });

  describe('saveWorkspace / loadWorkspace', () => {
    beforeEach(() => localStorage.clear());

    it('devuelve null si no hay nada guardado', () => {
      expect(loadWorkspace()).toBeNull();
    });

    it('guarda y recupera pestañas, código, breakpoints y pestaña activa', () => {
      const workspace = {
        version: 1 as const,
        activeTab: 1,
        modules: [
          { name: 'main.asg', source: 'NOP\nHALT', breakpoints: [1] },
          { name: 'lib.asg', source: '.data', breakpoints: [] },
        ],
      };
      expect(saveWorkspace(workspace)).toBe(true);
      expect(loadWorkspace()).toEqual(workspace);
    });

    it('descarta datos corruptos o de otra versión', () => {
      localStorage.setItem(WORKSPACE_STORAGE_KEY, '{no es json');
      expect(loadWorkspace()).toBeNull();

      localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify({ version: 2, activeTab: 0, modules: [] }));
      expect(loadWorkspace()).toBeNull();

      localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify({ version: 1, activeTab: 0, modules: [] }));
      expect(loadWorkspace()).toBeNull();

      localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify({ version: 1, activeTab: 0, modules: [{ name: 1 }] }));
      expect(loadWorkspace()).toBeNull();
    });

    it('sanea nombres, breakpoints y pestaña activa fuera de rango', () => {
      localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify({
        version: 1,
        activeTab: 7,
        modules: [
          { name: 'main.asg', source: 'NOP\r\n', breakpoints: [1, -2, 1.5, 'x'] },
          { name: 'main.asg', source: 'HALT' },
        ],
      }));
      expect(loadWorkspace()).toEqual({
        version: 1,
        activeTab: 1,
        modules: [
          { name: 'main.asg', source: 'NOP\n', breakpoints: [1] },
          { name: 'main (2).asg', source: 'HALT', breakpoints: [] },
        ],
      });
    });

    it('devuelve false si el navegador no permite guardar', () => {
      const failing = { setItem: () => { throw new Error('QuotaExceededError'); } } as unknown as Storage;
      expect(saveWorkspace({ version: 1, activeTab: 0, modules: [{ name: 'a.asg', source: '' }] }, failing)).toBe(false);
    });
  });
});
