import {
  Component,
  ElementRef,
  inject,
  effect,
  AfterViewInit,
  OnDestroy,
  viewChild,
  signal,
  computed,
  input
} from '@angular/core';
import { MatIcon } from '@angular/material/icon';
import { MatButton, MatIconButton } from '@angular/material/button';
import { MatDivider } from '@angular/material/list';
import { MatToolbar } from '@angular/material/toolbar';
import { MatTooltip } from '@angular/material/tooltip';
import { MatSlider, MatSliderThumb } from '@angular/material/slider';
import { MatDialog } from '@angular/material/dialog';
import { MatMenu, MatMenuItem, MatMenuTrigger } from '@angular/material/menu';
import { v4 as uuidv4 } from 'uuid';
import * as monaco from 'monaco-editor';
import { TranslocoDirective, TranslocoService } from '@jsverse/transloco';
import { AsgProcessorService, CLOCK_SPEEDS, formatClockSpeed } from '../../core/services/processor/asg.processor';
import { AsgProcessorFactoryService } from '../../core/services/processor/asg.processor-factory';
import { AsgAssemblerService } from '../../core/services/assembly/asg.assembler';
import { StaticSchedulingDialogComponent } from '../static-scheduling-dialog/static-scheduling-dialog.component';
import { asgLanguageConfig, asgLanguageTokens } from '../../core/helpers/asg.languaje';
import { ThemeService } from '../../services/theme';
import {
  CodeModule,
  IMPORT_ACCEPT,
  PROJECT_ZIP_NAME,
  buildProjectZip,
  downloadFile,
  loadWorkspace,
  readCodeFiles,
  sanitizeFileName,
  saveWorkspace,
  uniqueName,
} from '../../core/services/utils/asg.code-files';

const DEFAULT_TAB_NAME = 'main.asg';
const DEFAULT_SOURCE = `; Ejemplo ASG\n.text\nADDI R1, R0, #10\nLOOP: SUBI R1, R1, #1\nBNEZ R1, LOOP`;
//Espera tras el último cambio antes de autoguardar en localStorage.
const AUTOSAVE_DELAY_MS = 500;

interface TabState {
  id: string;
  name: string;
  model: monaco.editor.ITextModel;
  breakpoints: Set<number>; // líneas locales (base 1)
}

@Component({
  selector: 'app-editor',
  templateUrl: './editor.component.html',
  imports: [
    MatIcon,
    MatButton,
    MatIconButton,
    MatDivider,
    MatToolbar,
    MatTooltip,
    MatSlider,
    MatSliderThumb,
    MatMenu,
    MatMenuItem,
    MatMenuTrigger,
    TranslocoDirective,
  ],
  styleUrl: './editor.component.scss',
})
export class EditorComponent implements AfterViewInit, OnDestroy {

  // flag para controlar si hay que ocultar la botonera de ejecucion (para movil se oculta y aparece la flotante)
  readonly hideControls = input(false);
  private editor!: monaco.editor.IStandaloneCodeEditor;
  private readonly editorElement = viewChild<ElementRef<HTMLDivElement>>('editorContainer');

  private currentLineDecorations!: monaco.editor.IEditorDecorationsCollection;
  private breakpointDecorationsCollection!: monaco.editor.IEditorDecorationsCollection;
  private hoverBreakpointDecoration!: monaco.editor.IEditorDecorationsCollection;
  private errorLineDecoration!: monaco.editor.IEditorDecorationsCollection;
  private lastHoveredLine: number | null = null;

  private processorFactory = inject(AsgProcessorFactoryService);
  protected asgAssembler = inject(AsgAssemblerService);
  private themeService = inject(ThemeService);
  private dialog = inject(MatDialog);
  private transloco = inject(TranslocoService);

  protected readonly importAccept = IMPORT_ACCEPT;
  //true mientras se arrastran ficheros sobre el editor (para resaltar la zona de soltar el fichero).
  protected dragOver = signal(false);
  private dragDepth = 0;
  private autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly flushOnUnload = () => this.flushAutosave();

  /**
   * Devuelve el tipo de procesador actual basado en la configuracion del usuario
   * @protected
   */
  protected get processor(): AsgProcessorService {
    return this.processorFactory.getProcessor();
  }

  /**
   * PC actual
   * @protected
   */
  protected currentPC = computed(() => {
    return this.processor.pc;
  });

  /**
   * Velocidad de ejecucion actual (ciclos por segundo)
   * @protected
   */
  protected currentSpeed = computed(() => {
    return this.processor.cyclesPerSecond();
  });

  /** Posición del slider de velocidad (índice en CLOCK_SPEEDS) */
  protected speedIndex = computed(() => Math.max(0, CLOCK_SPEEDS.indexOf(this.currentSpeed())));
  protected readonly maxSpeedIndex = CLOCK_SPEEDS.length - 1;

  /**
   * Modo velocidad máxima (tantos ciclos por frame como permita el equipo)
   */
  performanceMode = computed(() => this.processor.maxSpeed());

  /**
   * TABS del editor
   * @protected
   */
  protected tabs = signal<TabState[]>([]);
  protected activeTabIndex = signal(0);

  /** lineOffsets[i] = número de líneas acumuladas antes del módulo i (offset de línea global). */
  private lineOffsets: number[] = [0];

  constructor() {
    // Autoguardado: cualquier cambio de pestañas, breakpoints o pestaña activa lanza un guardado.
    // Los cambios de texto llegan por onDidChangeModelContent (Monaco no notifica a los signals).
    effect(() => {
      this.tabs();
      this.activeTabIndex();
      this.scheduleAutosave();
    });

    effect(() => {
      const dark = this.themeService.isDark();
      if (this.editor)
        monaco.editor.setTheme(dark ? 'asg-dark' : 'asg-light');
    });

    // Flecha de ejecución: en cada ciclo (Run o Step) marca la línea de la última instrucción que ha
    // entrado al procesador, según lo que indique cada tipo de procesador
    effect(() => {
      const currentCycle = this.processor.cycle();
      const finished = this.processor.finished();
      if (!this.editor) return;

      if (currentCycle === 0 || finished) {
        this.currentLineDecorations?.set([]);
        return;
      }

      this.highlightActiveLines(this.processor.getActiveSourceLines());
    });
  }

  ngAfterViewInit() {
    setTimeout(() => this.initMonaco(), 0);
  }

  private initMonaco() {
    const element = this.editorElement();
    if (!element) {
      console.error('Editor container element not found');
      return;
    }
    monaco.languages.register({ id: 'asg' });
    monaco.languages.setMonarchTokensProvider('asg', asgLanguageTokens as monaco.languages.IMonarchLanguage);
    monaco.languages.setLanguageConfiguration('asg', asgLanguageConfig as monaco.languages.LanguageConfiguration);

    monaco.editor.defineTheme('asg-dark', {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'keyword',             foreground: '569cd6', fontStyle: 'bold'   },
        { token: 'variable.predefined', foreground: '9cdcfe'                      },
        { token: 'metatag',             foreground: 'dcdcaa'                      },
        { token: 'comment',             foreground: '6a9955', fontStyle: 'italic' },
        { token: 'number',              foreground: 'b5cea8'                      },
        { token: 'keyword.directive',   foreground: 'c586c0', fontStyle: 'bold'   },
        { token: 'string',              foreground: 'ce9178'                      },
        { token: 'number.hex',          foreground: 'b5cea8'                      },
        { token: 'number.float',        foreground: 'b5cea8'                      },
        { token: 'delimiter',           foreground: 'd4d4d4'                      },
      ],
      colors: { 'editor.background': '#1e1e1e' },
    });

    monaco.editor.defineTheme('asg-light', {
      base: 'vs',
      inherit: true,
      rules: [
        { token: 'keyword',             foreground: '0000ff', fontStyle: 'bold'   },
        { token: 'variable.predefined', foreground: '001080'                      },
        { token: 'metatag',             foreground: '795E26'                      },
        { token: 'comment',             foreground: '008000', fontStyle: 'italic' },
        { token: 'number',              foreground: '098658'                      },
        { token: 'keyword.directive',   foreground: 'af00db', fontStyle: 'bold'   },
        { token: 'string',              foreground: 'a31515'                      },
        { token: 'number.hex',          foreground: '098658'                      },
        { token: 'number.float',        foreground: '098658'                      },
        { token: 'delimiter',           foreground: '000000'                      },
      ],
      colors: { 'editor.background': '#ffffff' },
    });

    // Se restaura el último espacio de trabajo autoguardado; si no hay, el ejemplo inicial
    const saved = loadWorkspace();
    const initialModules: CodeModule[] = saved?.modules ?? [{ name: DEFAULT_TAB_NAME, source: DEFAULT_SOURCE }];
    this.tabs.set(initialModules.map(m => this.createTab(m)));
    const initialIndex = saved?.activeTab ?? 0;
    this.activeTabIndex.set(initialIndex);

    this.editor = monaco.editor.create(element.nativeElement, {
      theme: this.themeService.isDark() ? 'asg-dark' : 'asg-light',
      automaticLayout: true,
      glyphMargin: true,
      lineNumbers: 'on',
      lineNumbersMinChars: 3,
      lineDecorationsWidth: 4,
      minimap: { enabled: false },
    });
    this.editor.setModel(this.tabs()[initialIndex].model);

    this.currentLineDecorations = this.editor.createDecorationsCollection([]);
    this.breakpointDecorationsCollection = this.editor.createDecorationsCollection([]);
    this.hoverBreakpointDecoration = this.editor.createDecorationsCollection([]);
    this.errorLineDecoration = this.editor.createDecorationsCollection([]);

    this.editor.onMouseDown((e: monaco.editor.IEditorMouseEvent) => {
      if (e.target.type === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) {
        const line = e.target.position?.lineNumber;
        if (line && this.isInstructionLine(line)) this.toggleBreakpoint(line);
      }
    });

    this.editor.onMouseMove((e: monaco.editor.IEditorMouseEvent) => {
      if (e.target.type === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) {
        const line = e.target.position?.lineNumber;
        if (line === this.lastHoveredLine) return;
        this.lastHoveredLine = line ?? null;

        const tab = this.tabs()[this.activeTabIndex()];
        if (line && this.isInstructionLine(line) && !tab.breakpoints.has(line)) {
          this.hoverBreakpointDecoration.set([{
            range: new monaco.Range(line, 1, line, 1),
            options: { isWholeLine: false, glyphMarginClassName: 'breakpoint-glyph-hover' },
          }]);
        } else {
          this.hoverBreakpointDecoration.set([]);
        }
      } else {
        if (this.lastHoveredLine !== null) {
          this.lastHoveredLine = null;
          this.hoverBreakpointDecoration.set([]);
        }
      }
    });

    this.editor.onMouseLeave(() => {
      this.lastHoveredLine = null;
      this.hoverBreakpointDecoration.set([]);
    });

    this.editor.onDidChangeModelContent(() => {
      this.followBreakpointEdits();
      this.scheduleAutosave();
    });
    // Breakpoints restaurados del autoguardado
    this.updateBreakpointMarkers();

    window.addEventListener('beforeunload', this.flushOnUnload);
  }

  private createTab(module: CodeModule): TabState {
    return {
      id: uuidv4(),
      name: module.name,
      model: monaco.editor.createModel(module.source, 'asg'),
      breakpoints: new Set(module.breakpoints ?? []),
    };
  }

  /**
   * Al editar el texto, Monaco desplaza las marcas de breakpoint junto a sus líneas, pero los números
   * guardados en la pestaña no cambian. Se recalculan a partir de las marcas (descartando las que hayan
   * quedado en una línea sin instrucción) para que el procesador pare donde se ve el breakpoint.
   */
  private followBreakpointEdits() {
    const index = this.activeTabIndex();
    const tab = this.tabs()[index];
    const lines = new Set(this.breakpointDecorationsCollection.getRanges()
      .map(range => range.startLineNumber)
      .filter(line => this.isInstructionLine(line)));

    const unchanged = lines.size === tab.breakpoints.size && [...lines].every(line => tab.breakpoints.has(line));
    if (unchanged) return;

    this.tabs.update(tabs => tabs.map((t, i) => i === index ? { ...t, breakpoints: lines } : t));
    this.updateBreakpointMarkers();
    this.syncBreakpoints();
  }

  addTab() {
    const tabs = this.tabs();
    // Nombre único: tras importar puede existir ya un modulo_N.asg
    const name = uniqueName(`modulo_${tabs.length + 1}.asg`, tabs.map(t => t.name));
    this.tabs.update(current => [...current, this.createTab({ name, source: '' })]);
    this._switchModel(this.tabs().length - 1);
  }

  //Nueva funcionalidad: Importar / exportar

  /**
   * Ficheros elegidos con el selector del menú Archivo
   * @param input
   */
  async onImportFiles(input: HTMLInputElement) {
    const files = Array.from(input.files ?? []);
    // Se vacía para que volver a elegir el mismo fichero dispare otra vez el evento change
    input.value = '';
    await this.importFiles(files);
  }

  onDragEnter(event: DragEvent) {
    if (!this.isFileDrag(event)) return;
    event.preventDefault();
    this.dragDepth++;
    this.dragOver.set(true);
  }

  onDragOver(event: DragEvent) {
    if (!this.isFileDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = this.processor.isRunning() ? 'none' : 'copy';
  }

  onDragLeave(event: DragEvent) {
    if (!this.isFileDrag(event)) return;
    this.dragDepth = Math.max(0, this.dragDepth - 1);
    if (this.dragDepth === 0) this.dragOver.set(false);
  }

  async onDrop(event: DragEvent) {
    if (!this.isFileDrag(event)) return;
    event.preventDefault();
    this.dragDepth = 0;
    this.dragOver.set(false);
    await this.importFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  private isFileDrag(event: DragEvent): boolean {
    return Array.from(event.dataTransfer?.types ?? []).includes('Files');
  }

  /**
   * Abre cada módulo importado en una pestaña nueva (con nombre único). Si solo está abierta la pestaña inicial sin modificar (o vacía), se sustituye en lugar de dejarla al lado
   * @param files
   */
  async importFiles(files: File[]) {
    if (files.length === 0 || !this.editor) return;
    if (this.processor.isRunning()) {
      this.processor.addLog(this.transloco.translate('EDITOR.IMPORT_WHILE_RUNNING'), 'warning');
      return;
    }

    const { modules, errors } = await readCodeFiles(files);
    for (const error of errors) {
      this.processor.addLog(
        this.transloco.translate(`EDITOR.IMPORT_ERROR.${error.reason}`, { file: error.file }),
        'error',
      );
    }
    if (modules.length === 0) return;

    const replacePristine = this.isPristine();
    const previous = this.tabs();
    const kept = replacePristine ? [] : previous;
    const names = kept.map(t => t.name);
    const imported = modules.map(m => {
      const name = uniqueName(m.name, names);
      names.push(name);
      return this.createTab({ name, source: m.source });
    });

    this.currentLineDecorations?.set([]);
    this.errorLineDecoration?.set([]);
    this.hoverBreakpointDecoration?.set([]);
    this.tabs.set([...kept, ...imported]);
    this._switchModel(kept.length);
    // Tras cambiar de modelo: Monaco no debe tener asignado un modelo ya liberado
    if (replacePristine) previous.forEach(t => t.model.dispose());

    this.processor.addLog(
      this.transloco.translate('EDITOR.IMPORT_SUCCESS', { count: imported.length }),
      'success',
    );
  }

  /**
   * Única pestaña, con el ejemplo inicial sin tocar o vacía: se puede sustituir al importar
   * @private
   */
  private isPristine(): boolean {
    const tabs = this.tabs();
    if (tabs.length !== 1) return false;
    const source = tabs[0].model.getValue();
    return source.trim() === '' || (tabs[0].name === DEFAULT_TAB_NAME && source === DEFAULT_SOURCE);
  }

  exportActiveTab() {
    const tab = this.tabs()[this.activeTabIndex()];
    if (!tab) return;
    downloadFile(tab.model.getValue(), sanitizeFileName(tab.name), 'text/plain;charset=utf-8');
  }

  exportProject() {
    const modules = this.tabs().map(tab => ({ name: tab.name, source: tab.model.getValue() }));
    if (modules.length === 0) return;
    // Copia a un ArrayBuffer propio: los tipos de TS no aceptan en Blob un Uint8Array<ArrayBufferLike>
    downloadFile(buildProjectZip(modules).slice().buffer as ArrayBuffer, PROJECT_ZIP_NAME, 'application/zip');
  }

  //Funcionalidad: Autoguardado en localStorage

  private scheduleAutosave() {
    if (!this.editor) return;
    if (this.autosaveTimer) clearTimeout(this.autosaveTimer);
    this.autosaveTimer = setTimeout(() => this.flushAutosave(), AUTOSAVE_DELAY_MS);
  }

  private flushAutosave() {
    if (this.autosaveTimer) {
      clearTimeout(this.autosaveTimer);
      this.autosaveTimer = null;
    }
    const tabs = this.tabs();
    if (!this.editor || tabs.length === 0) return;
    saveWorkspace({
      version: 1,
      activeTab: this.activeTabIndex(),
      modules: tabs.map(tab => ({
        name: tab.name,
        source: tab.model.getValue(),
        breakpoints: [...tab.breakpoints].sort((a, b) => a - b),
      })),
    });
  }

  closeTab(index: number, event: MouseEvent) {
    event.stopPropagation();
    if (this.tabs().length <= 1) return;

    this.tabs()[index].model.dispose();
    this.tabs.update(tabs => tabs.filter((_, i) => i !== index));

    const current = this.activeTabIndex();
    const newIndex = index < current ? current - 1
      : index === current ? Math.min(index, this.tabs().length - 1)
        : current;

    this.currentLineDecorations?.set([]);
    this.errorLineDecoration?.set([]);
    this._switchModel(newIndex);
  }

  activateTab(index: number) {
    if (index === this.activeTabIndex()) return;
    this.currentLineDecorations?.set([]);
    this.hoverBreakpointDecoration?.set([]);
    this.errorLineDecoration?.set([]);
    this._switchModel(index);
  }

  private _switchModel(index: number) {
    this.activeTabIndex.set(index);
    if (this.editor) {
      this.editor.setModel(this.tabs()[index].model);
      this.updateBreakpointMarkers();
    }
  }

  toggleBreakpoint(localLine: number) {
    // Actualización inmutable para que el signal notifique el cambio (necesario con OnPush,
    // ya que el evento viene de Monaco y no de una plantilla de Angular)
    const activeIndex = this.activeTabIndex();
    this.tabs.update(tabs => tabs.map((tab, i) => {
      if (i !== activeIndex) return tab;
      const breakpoints = new Set(tab.breakpoints);
      if (breakpoints.has(localLine)) {
        breakpoints.delete(localLine);
      } else {
        breakpoints.add(localLine);
      }
      return { ...tab, breakpoints };
    }));
    this.updateBreakpointMarkers();
    // Con el programa ya cargado (p. ej. en pausa), el procesador debe conocer el cambio sin re-ensamblar
    this.syncBreakpoints();
  }

  /** Pasa al procesador los breakpoints de todas las pestañas, convertidos a líneas globales del programa cargado. */
  private syncBreakpoints() {
    const globalBreakpoints: number[] = [];
    this.tabs().forEach((tab, i) => {
      tab.breakpoints.forEach(localLine => globalBreakpoints.push(localLine + (this.lineOffsets[i] ?? 0)));
    });
    this.processor.setBreakpointLines(globalBreakpoints);
  }

  updateBreakpointMarkers() {
    if (!this.editor || !this.breakpointDecorationsCollection) return;
    const tab = this.tabs()[this.activeTabIndex()];
    const decorations = Array.from(tab.breakpoints).map(line => ({
      range: new monaco.Range(line, 1, line, 1),
      options: { isWholeLine: false, glyphMarginClassName: 'breakpoint-glyph' },
    }));
    this.breakpointDecorationsCollection.set(decorations);
  }

  get hasBreakpoints(): boolean {
    return this.tabs().some(tab => tab.breakpoints.size > 0);
  }

  /** Convierte una línea global (post-enlace) a { tabIndex, localLine }. */
  private globalToLocal(globalLine: number): { tabIndex: number; localLine: number } {
    const offsets = this.lineOffsets;
    for (let i = offsets.length - 1; i >= 0; i--) {
      if (i === 0 || globalLine > offsets[i]) {
        return { tabIndex: i, localLine: globalLine - offsets[i] };
      }
    }
    return { tabIndex: 0, localLine: globalLine };
  }

  /**
   * Marca con la flecha de ejecución las líneas globales indicadas (de la más antigua a la más joven).
   * Cambia a la pestaña de la más joven y solo marca las que pertenecen a esa pestaña.
   */
  private highlightActiveLines(globalLines: number[]) {
    if (!this.editor || !this.currentLineDecorations) return;
    if (globalLines.length === 0) {
      this.currentLineDecorations.set([]);
      return;
    }

    const youngest = this.globalToLocal(globalLines[globalLines.length - 1]);
    if (youngest.tabIndex !== this.activeTabIndex()) this.activateTab(youngest.tabIndex);

    this.currentLineDecorations.set(globalLines
      .map(line => this.globalToLocal(line))
      .filter(({ tabIndex }) => tabIndex === youngest.tabIndex)
      .map(({ localLine }) => ({
        range: new monaco.Range(localLine, 1, localLine, 1),
        options: {
          isWholeLine: true,
          className: 'current-line-highlight',
          glyphMarginClassName: 'current-line-margin',
        },
      })));
    this.editor.revealLineInCenterIfOutsideViewport(youngest.localLine);
  }


  compileAndLoad(): boolean {
    if (!this.editor) return false;

    const modules = this.tabs().map(tab => ({ name: tab.name, source: tab.model.getValue() }));
    const result = this.asgAssembler.assembleProgram(modules);

    if (!result.success) {
      this.processor.addLog(result.message, 'error');
      this.highlightErrorLine(result.errorLine, result.errorModule, result.lineOffsets);
      return false;
    }

    this.lineOffsets = result.lineOffsets;
    this.errorLineDecoration?.set([]);

    const pcToLine = new Map<number, number>();
    result.instructions.forEach(instr => pcToLine.set(instr.pc, instr.id));

    this.syncBreakpoints();

    this.processor.load(result.instructionBinary, result.dataBuffer, result.initialCodePtr, pcToLine);
    return true;
  }

  private highlightErrorLine(globalLine: number, moduleIndex: number, lineOffsets: number[]) {
    if (globalLine <= 0) return;
    const tabIndex = Math.max(0, Math.min(moduleIndex, this.tabs().length - 1));
    if (tabIndex !== this.activeTabIndex()) this.activateTab(tabIndex);
    const localLine = globalLine - (lineOffsets[tabIndex] ?? 0);
    this.errorLineDecoration?.set([{
      range: new monaco.Range(localLine, 1, localLine, 1),
      options: { isWholeLine: true, className: 'error-line-highlight' },
    }]);
    this.editor.revealLineInCenterIfOutsideViewport(localLine);
  }

  /** Devuelve true si la línea contiene una instrucción ASG (token 'keyword'). */
  private isInstructionLine(line: number): boolean {
    const model = this.editor.getModel();
    if (!model) return false;
    const content = model.getLineContent(line);
    if (!content.trim()) return false;
    const lineTokens = monaco.editor.tokenize(content, 'asg')[0] ?? [];
    return lineTokens.some(t => t.type === 'keyword.asg');
  }

  clearEditor() {
    const tab = this.tabs()[this.activeTabIndex()];
    tab.model.setValue('');
  }

  onRun() {
    const proc = this.processor;
    if (proc.cycle() === 0 || proc.isStopped()) {
      proc.reset();
      if (!this.compileAndLoad()) {
        proc.pause();
        return;
      }
    }
    proc.run();
  }

  onStop() {
    this.processor.stop();
  }

  onStep() {
    const proc = this.processor;
    if (proc.cycle() === 0 || proc.isStopped()) {
      proc.reset();
      if (!this.compileAndLoad()) return;
    }
    // La flecha del editor la actualiza el effect de la línea activa al cambiar el ciclo
    proc.nextCycle();
    if (proc.isFinished()) {
      proc.finished.set(true);
      proc.addLog('Programa finalizado', 'success');
    }
  }

  onRunToBreakpoint() {
    const proc = this.processor;
    if (proc.cycle() === 0 || proc.isStopped()) {
      proc.reset();
      if (!this.compileAndLoad()) return;
    }
    proc.run();
  }

  formatLabel(index: number): string {
    return formatClockSpeed(CLOCK_SPEEDS[index]);
  }

  onSpeedChange(index: number) {
    this.processor.cyclesPerSecond.set(CLOCK_SPEEDS[index]);
  }

  togglePerformanceMode() {
    this.processor.maxSpeed.update(max => !max);
  }

  openStaticSchedulingDialog() {
    const tab = this.tabs()[this.activeTabIndex()];
    const source = tab.model.getValue();

    const dialogRef = this.dialog.open(StaticSchedulingDialogComponent, {
      width: '70vw',
      maxWidth: '70vw',
      data: { source }
    });

    dialogRef.afterClosed().subscribe(optimizedCode => {
      if (optimizedCode) {
        tab.model.setValue(optimizedCode);
      }
    });
  }

  ngOnDestroy() {
    window.removeEventListener('beforeunload', this.flushOnUnload);
    this.flushAutosave();
    this.tabs().forEach(tab => tab.model.dispose());
    if (this.editor) this.editor.dispose();
  }

  velocidadHz(): string {
    return formatClockSpeed(this.currentSpeed());
  }
}
