import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { open } from '@tauri-apps/plugin-dialog';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import './PreferenceDialog.css';

interface PreferenceDialogProps {
  isOpen: boolean;
  standalone?: boolean;
  onClose: () => void;
  initialDefaultPath?: string;
  initialQuickAccessFolders?: string[];
  initialEditableFolders?: string[];
  initialReadonlyFolders?: string[];
  initialColumnSettings?: { key: string; visible: boolean }[];
  initialLanguage?: string;
  initialUsePdfWorker?: boolean;
  initialUseImageViewer?: boolean;
  initialUseVideoPlayer?: boolean;
  initialUseMarkdownEditor?: boolean;
  initialUseExcelViewer?: boolean;
  initialUseZipViewer?: boolean;
  initialLicenseEmail?: string;
  initialLicenseCode?: string;
  initialDisableUpdateCheck?: boolean;
  initialPdfExportPath?: string;
  initialActivityLogEnabled?: boolean;
  initialActivityLogDir?: string;
  initialActivityLogMaxSizeMb?: number;
  initialSearchEnabled?: boolean;
  initialMftIndexEnabled?: boolean;
  initialMftChangeMonitorEnabled?: boolean;
  initialMftChangeMonitorMode?: 'search' | 'drive' | 'both';
  initialMftChangeExcludePatterns?: string[];
  licenseInfo?: any;
  onActivateLicense?: (email: string, code: string) => Promise<void>;
  onSave: (
    newDefaultPath: string,
    newQuickAccess?: string[],
    newEditable?: string[],
    newReadonly?: string[],
    newColumnSettings?: { key: string; visible: boolean }[],
    newLanguage?: string,
    newUsePdfWorker?: boolean,
    newLicenseEmail?: string,
    newLicenseCode?: string,
    newDisableUpdateCheck?: boolean,
    newPdfExportPath?: string,
    newUseImageViewer?: boolean,
    newUseVideoPlayer?: boolean,
    newUseMarkdownEditor?: boolean,
    newUseExcelViewer?: boolean,
    newUseZipViewer?: boolean,
    newActivityLogEnabled?: boolean,
    newActivityLogDir?: string,
    newActivityLogMaxSizeMb?: number,
    newSearchEnabled?: boolean,
    newMftIndexEnabled?: boolean,
    newMftChangeMonitorEnabled?: boolean,
    newMftChangeMonitorMode?: 'search' | 'drive' | 'both',
    newMftChangeExcludePatterns?: string[]
  ) => void | Promise<void>;
}

export const DEFAULT_MFT_EXCLUDE_PATTERNS: string[] = [
  'C:\\Windows\\',
  '\\AppData\\Local\\Temp\\',
  '\\AppData\\Local\\Google\\Chrome\\',
  '\\AppData\\Local\\Microsoft\\Edge\\',
  '\\$Recycle.Bin\\',
  '\\System Volume Information\\',
  '\\node_modules\\',
  '\\.git\\objects\\',
  '\\target\\',
];

const DEFAULT_COLUMN_SETTINGS = [
  { key: 'name', visible: true },
  { key: 'size', visible: true },
  { key: 'type', visible: true },
  { key: 'birthtime', visible: true },
  { key: 'mtime', visible: true },
  { key: 'atime', visible: true },
  { key: 'path', visible: true },
];

export default function PreferenceDialog({ isOpen, standalone = false, onClose, initialDefaultPath, initialQuickAccessFolders, initialEditableFolders, initialReadonlyFolders, initialColumnSettings, initialLanguage, initialUsePdfWorker, initialUseImageViewer, initialUseVideoPlayer, initialUseMarkdownEditor, initialUseExcelViewer, initialUseZipViewer, initialLicenseEmail, initialLicenseCode, initialDisableUpdateCheck, initialPdfExportPath, initialActivityLogEnabled, initialActivityLogDir, initialActivityLogMaxSizeMb, initialSearchEnabled, initialMftIndexEnabled, initialMftChangeMonitorEnabled, initialMftChangeMonitorMode, initialMftChangeExcludePatterns, licenseInfo: _licenseInfo, onActivateLicense: _onActivateLicense, onSave }: PreferenceDialogProps) {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<'General' | 'Folder' | 'Apps'>('General');
  const [path, setPath] = useState(initialDefaultPath || '');
  const [editable, setEditable] = useState<string[]>(initialEditableFolders || []);
  const [readonly, setReadonly] = useState<string[]>(initialReadonlyFolders || []);
  const [columnSettings, setColumnSettings] = useState<{ key: string; visible: boolean }[]>(initialColumnSettings && initialColumnSettings.length > 0 ? initialColumnSettings : DEFAULT_COLUMN_SETTINGS);
  const [language, setLanguage] = useState<string>(initialLanguage || 'en');
  const [usePdfWorker, setUsePdfWorker] = useState<boolean>(initialUsePdfWorker !== false);
  const [useImageViewer, setUseImageViewer] = useState<boolean>(initialUseImageViewer !== false);
  const [useVideoPlayer, setUseVideoPlayer] = useState<boolean>(initialUseVideoPlayer !== false);
  const [useMarkdownEditor, setUseMarkdownEditor] = useState<boolean>(initialUseMarkdownEditor !== false);
  const [useExcelViewer, setUseExcelViewer] = useState<boolean>(Boolean(initialUseExcelViewer));
  const [useZipViewer, setUseZipViewer] = useState<boolean>(initialUseZipViewer !== false);
  const [licenseEmail, setLicenseEmail] = useState<string>(initialLicenseEmail || '');
  const [licenseCode, setLicenseCode] = useState<string>(initialLicenseCode || '');
  const [disableUpdateCheck, setDisableUpdateCheck] = useState<boolean>(!!initialDisableUpdateCheck);
  const [pdfExportPath, setPdfExportPath] = useState<string>(initialPdfExportPath || '');
  const [activityLogEnabled, setActivityLogEnabled] = useState<boolean>(initialActivityLogEnabled !== false);
  const [activityLogDir, setActivityLogDir] = useState<string>(initialActivityLogDir || '');
  const [activityLogMaxSizeMb, setActivityLogMaxSizeMb] = useState<number>(initialActivityLogMaxSizeMb || 2);
  const [defaultLogDir, setDefaultLogDir] = useState<string>('');
  const [searchEnabled, setSearchEnabled] = useState<boolean>(initialSearchEnabled !== false);
  const [mftIndexEnabled, setMftIndexEnabled] = useState<boolean>(initialMftIndexEnabled !== false);
  // Default OFF as requested
  const [mftChangeMonitorEnabled, setMftChangeMonitorEnabled] = useState<boolean>(initialMftChangeMonitorEnabled === true);
  const [mftChangeMonitorMode, setMftChangeMonitorMode] = useState<'search' | 'drive' | 'both'>(initialMftChangeMonitorMode || 'both');
  const [mftExcludeText, setMftExcludeText] = useState<string>(
    (initialMftChangeExcludePatterns && initialMftChangeExcludePatterns.length > 0
      ? initialMftChangeExcludePatterns
      : DEFAULT_MFT_EXCLUDE_PATTERNS
    ).join('\n')
  );

  // Dragging state
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });

  // Helper to get basename from path
  const getBaseName = (p: string) => p.split(/[/\\]/).filter(Boolean).pop() || p;

  const [alertMessage, setAlertMessage] = useState<{ title: string, message: string } | null>(null);
  const [confirmAction, setConfirmAction] = useState<{ title: string, message: string, onConfirm: () => void } | null>(null);

  useEffect(() => {
    if (isOpen) {
      setActiveTab('General');
      setPath(initialDefaultPath || '');
      setEditable(initialEditableFolders || []);
      setReadonly(initialReadonlyFolders || []);
      setColumnSettings(initialColumnSettings && initialColumnSettings.length > 0 ? initialColumnSettings : DEFAULT_COLUMN_SETTINGS);
      setLanguage(initialLanguage || 'en');
      setUsePdfWorker(initialUsePdfWorker !== false);
      setUseImageViewer(initialUseImageViewer !== false);
      setUseVideoPlayer(initialUseVideoPlayer !== false);
      setUseMarkdownEditor(initialUseMarkdownEditor !== false);
      setUseExcelViewer(Boolean(initialUseExcelViewer));
      setUseZipViewer(initialUseZipViewer !== false);
      setLicenseEmail(initialLicenseEmail || '');
      setLicenseCode(initialLicenseCode || '');
      setDisableUpdateCheck(!!initialDisableUpdateCheck);
      setPdfExportPath(initialPdfExportPath || '');
      setActivityLogEnabled(initialActivityLogEnabled !== false);
      setActivityLogDir(initialActivityLogDir || '');
      setActivityLogMaxSizeMb(initialActivityLogMaxSizeMb || 2);
      setSearchEnabled(initialSearchEnabled !== false);
      setMftIndexEnabled(initialMftIndexEnabled !== false);
      setMftChangeMonitorEnabled(initialMftChangeMonitorEnabled === true);
      setMftChangeMonitorMode(initialMftChangeMonitorMode || 'both');
      setMftExcludeText(
        (initialMftChangeExcludePatterns && initialMftChangeExcludePatterns.length > 0
          ? initialMftChangeExcludePatterns
          : DEFAULT_MFT_EXCLUDE_PATTERNS
        ).join('\n')
      );
      setPosition({ x: 0, y: 0 });
      invoke<string>('get_default_activity_log_dir')
        .then((dir) => setDefaultLogDir(dir))
        .catch(() => { });
    }
  }, [isOpen, initialDefaultPath, initialQuickAccessFolders, initialEditableFolders, initialReadonlyFolders, initialColumnSettings, initialLanguage, initialUsePdfWorker, initialUseImageViewer, initialUseVideoPlayer, initialUseMarkdownEditor, initialUseExcelViewer, initialUseZipViewer, initialLicenseEmail, initialLicenseCode, initialDisableUpdateCheck, initialPdfExportPath, initialActivityLogEnabled, initialActivityLogDir, initialActivityLogMaxSizeMb, initialSearchEnabled, initialMftIndexEnabled, initialMftChangeMonitorEnabled, initialMftChangeMonitorMode, initialMftChangeExcludePatterns]);

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (isDragging) {
        setPosition({
          x: e.clientX - dragStart.x,
          y: e.clientY - dragStart.y
        });
      }
    };
    const handleMouseUp = () => {
      setIsDragging(false);
    };

    if (isDragging) {
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', handleMouseUp);
    }

    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isDragging, dragStart]);

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    // Prevent dragging if clicking on the close button
    if ((e.target as HTMLElement).closest('button')) {
      return;
    }
    if (standalone) {
      if (e.button === 0) {
        getCurrentWindow().startDragging().catch(() => { });
      }
      return;
    }
    setIsDragging(true);
    setDragStart({
      x: e.clientX - position.x,
      y: e.clientY - position.y
    });
  };

  const handleBrowse = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: t('preferences.defaultStartFolder'),
        defaultPath: path,
      });
      if (selected && typeof selected === 'string') {
        setPath(selected);
      }
    } catch (error) {
      console.error(error);
    }
  };

  const handleAddEditableFolder = async () => {
    try {
      const selected = await open({ directory: true, multiple: false, title: t('preferences.editableFolders') });
      if (selected && typeof selected === 'string') {
        if (!editable.includes(selected)) {
          setEditable(prev => [...prev, selected]);
          // Remove from readonly if present
          setReadonly(prev => prev.filter(p => p !== selected));
        }
      }
    } catch (error) {
      console.error(error);
    }
  };

  const handleAddReadonlyFolder = async () => {
    try {
      const selected = await open({ directory: true, multiple: false, title: t('preferences.readonlyFolders') });
      if (selected && typeof selected === 'string') {
        if (!readonly.includes(selected)) {
          setReadonly(prev => [...prev, selected]);
          // Remove from editable if present
          setEditable(prev => prev.filter(p => p !== selected));
        }
      }
    } catch (error) {
      console.error(error);
    }
  };

  const handleRemoveFolderList = (folder: string, list: string[], setList: (l: string[]) => void) => {
    setList(list.filter((f) => f !== folder));
  };

  const handleSave = async () => {
    // Ensure editable/readonly do not contain the same paths: editable takes precedence
    const finalEditable = Array.from(new Set(editable));
    const finalReadonly = Array.from(new Set(readonly.filter(r => !finalEditable.includes(r))));
    const parsedExcludes = mftExcludeText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    await onSave(
      path,
      initialQuickAccessFolders,
      finalEditable,
      finalReadonly,
      columnSettings,
      language,
      usePdfWorker,
      licenseEmail,
      licenseCode,
      disableUpdateCheck,
      pdfExportPath,
      useImageViewer,
      useVideoPlayer,
      useMarkdownEditor,
      useExcelViewer,
      useZipViewer,
      activityLogEnabled,
      activityLogDir.trim(),
      activityLogMaxSizeMb,
      searchEnabled,
      searchEnabled ? mftIndexEnabled : false,
      searchEnabled ? mftChangeMonitorEnabled : false,
      mftChangeMonitorMode,
      parsedExcludes
    );
    onClose();
  };

  const handleMoveColumn = (index: number, direction: 'up' | 'down') => {
    const newSettings = [...columnSettings];
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    if (targetIndex < 0 || targetIndex >= newSettings.length) return;
    [newSettings[index], newSettings[targetIndex]] = [newSettings[targetIndex], newSettings[index]];
    setColumnSettings(newSettings);
  };

  const handleToggleColumn = (key: string) => {
    setColumnSettings(prev => prev.map(col =>
      col.key === key ? { ...col, visible: !col.visible } : col
    ));
  };

  if (!isOpen) return null;

  const columnLabels: Record<string, string> = {
    name: t('columns.name'), size: t('columns.size'), type: t('columns.type'),
    birthtime: t('columns.birthtime'), mtime: t('columns.mtime'),
    atime: t('columns.atime'), path: t('columns.path')
  };

  const renderFolderList = (title: string, list: string[], onAdd: () => void, onRemove: (f: string) => void) => (
    <div className="preference-item">
      <div className="preference-label-group">
        <span className="label-text">{title}</span>
        <span className="preference-badge">{list.length}</span>
      </div>
      <div className="folder-card-list">
        {list.length === 0 ? (
          <div style={{ padding: '20px', textAlign: 'center', color: '#94a3b8', fontSize: '0.85rem' }}>{t('preferences.noFoldersAdded')}</div>
        ) : (
          list.map((folder) => (
            <div key={folder} className="folder-card-item">
              <div className="folder-info">
                <span className="folder-name">📁 {getBaseName(folder)}</span>
                <span className="folder-path" title={folder}>{folder}</span>
              </div>
              <button className="btn-icon-delete" onClick={() => onRemove(folder)} title="Remove">🗑️</button>
            </div>
          ))
        )}
      </div>
      <button className="btn-add" onClick={onAdd}>{t('preferences.addFolder')}</button>
    </div>
  );

  return (
    <div className={standalone ? 'preference-standalone' : 'preference-overlay'}>
      <div
        className={`preference-modal ${standalone ? 'standalone' : ''}`}
        style={standalone ? undefined : { transform: `translate(${position.x}px, ${position.y}px)` }}
      >
        <div
          className="preference-header"
          data-tauri-drag-region={standalone ? true : undefined}
          onMouseDown={handleMouseDown}
          style={{ cursor: standalone ? 'default' : (isDragging ? 'grabbing' : 'grab') }}
        >
          <h3 style={{ pointerEvents: 'none' }}>{t('preferences.title')}</h3>
          <button className="close-btn" onClick={onClose}>&times;</button>
        </div>
        <div className="preference-tabs">
          <button
            className={`preference-tab ${activeTab === 'General' ? 'active' : ''}`}
            onClick={() => setActiveTab('General')}
          >
            {t('preferences.general')}
          </button>
          <button
            className={`preference-tab ${activeTab === 'Folder' ? 'active' : ''}`}
            onClick={() => setActiveTab('Folder')}
          >
            {t('preferences.folder')}
          </button>
          <button
            className={`preference-tab ${activeTab === 'Apps' ? 'active' : ''}`}
            onClick={() => setActiveTab('Apps')}
          >
            {t('preferences.apps', 'Apps')}
          </button>
        </div>
        <div className="preference-body">
          {activeTab === 'General' && (
            <>
              <div className="preference-item">
                <span className="label-text">{t('preferences.language')}</span>
                <div className="input-group">
                  <select
                    value={language}
                    onChange={(e) => setLanguage(e.target.value)}
                    style={{ flex: 1, padding: '8px 12px', borderRadius: '6px', border: '1px solid rgba(255, 255, 255, 0.12)', backgroundColor: '#1e293b', color: '#f8fafc', fontSize: '0.9rem', outline: 'none' }}
                  >
                    <option value="ar" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_ar')}</option>
                    <option value="de-AT" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_de_AT')}</option>
                    <option value="bn" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_bn')}</option>
                    <option value="my" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_my')}</option>
                    <option value="km" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_km')}</option>
                    <option value="yue" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_yue')}</option>
                    <option value="zh" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_zh')}</option>
                    <option value="cs" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_cs')}</option>
                    <option value="en" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_en')}</option>
                    <option value="fr" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_fr')}</option>
                    <option value="de" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_de')}</option>
                    <option value="el" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_el')}</option>
                    <option value="id" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_id')}</option>
                    <option value="it" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_it')}</option>
                    <option value="ja" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_ja')}</option>
                    <option value="ko" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_ko')}</option>
                    <option value="lo" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_lo')}</option>
                    <option value="ms" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_ms')}</option>
                    <option value="mn" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_mn')}</option>
                    <option value="pl" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_pl')}</option>
                    <option value="ru" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_ru')}</option>
                    <option value="es" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_es')}</option>
                    <option value="zh-TW" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_zh_TW')}</option>
                    <option value="th" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_th')}</option>
                    <option value="tr" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_tr')}</option>
                    <option value="vi" style={{ backgroundColor: '#1e293b', color: '#f8fafc' }}>{t('preferences.lang_vi')}</option>
                  </select>
                </div>
              </div>
              <div className="preference-item" style={{ marginTop: '8px' }}>
                <span className="label-text">PDF Export Directory (Leave empty to use same directory as original file)</span>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <input
                    type="text"
                    value={pdfExportPath}
                    onChange={(e) => setPdfExportPath(e.target.value)}
                    placeholder="e.g. C:\Users\Document\PDFs"
                    style={{ flex: 1 }}
                  />
                  <button className="btn-secondary" onClick={async () => {
                    const selected = await open({
                      directory: true,
                      multiple: false,
                      defaultPath: pdfExportPath || undefined,
                    });
                    if (selected && typeof selected === 'string') {
                      setPdfExportPath(selected);
                    }
                  }}>
                    Browse
                  </button>
                </div>
              </div>
              <div className="preference-item" style={{ marginTop: '8px', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)', backgroundColor: 'rgba(15, 23, 42, 0.45)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', color: '#f8fafc', fontSize: '0.9rem', fontWeight: 600 }}>
                    <input
                      type="checkbox"
                      checked={activityLogEnabled}
                      onChange={(e) => setActivityLogEnabled(e.target.checked)}
                    />
                    <span>{t('preferences.activityLogEnable', 'Activity Log (File & Folder Operations)')}</span>
                  </label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span style={{ fontSize: '0.78rem', color: '#94a3b8' }}>Max size:</span>
                    <select
                      value={activityLogMaxSizeMb}
                      disabled={!activityLogEnabled}
                      onChange={(e) => setActivityLogMaxSizeMb(Number(e.target.value) || 2)}
                      style={{ padding: '3px 8px', borderRadius: '5px', border: '1px solid rgba(255, 255, 255, 0.14)', backgroundColor: '#1e293b', color: '#f8fafc', fontSize: '0.8rem', outline: 'none' }}
                    >
                      <option value={1}>1 MB</option>
                      <option value={2}>2 MB (Default)</option>
                      <option value={5}>5 MB</option>
                      <option value={10}>10 MB</option>
                      <option value={20}>20 MB</option>
                    </select>
                  </div>
                </div>
                <span className="label-text" style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
                  {t('preferences.activityLogDir', 'Log Folder (Leave empty for default)')}
                </span>
                <div style={{ display: 'flex', gap: '6px', marginTop: '4px' }}>
                  <input
                    type="text"
                    value={activityLogDir}
                    disabled={!activityLogEnabled}
                    onChange={(e) => setActivityLogDir(e.target.value)}
                    placeholder={defaultLogDir || 'Default app logs folder'}
                    style={{ flex: 1, opacity: activityLogEnabled ? 1 : 0.55 }}
                  />
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={!activityLogEnabled}
                    onClick={async () => {
                      const selected = await open({
                        directory: true,
                        multiple: false,
                        defaultPath: activityLogDir || defaultLogDir || undefined,
                      });
                      if (selected && typeof selected === 'string') {
                        setActivityLogDir(selected);
                      }
                    }}
                  >
                    Browse
                  </button>
                  {activityLogDir && (
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={!activityLogEnabled}
                      onClick={() => setActivityLogDir('')}
                      title="Reset to default log folder"
                    >
                      Default
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      const target = activityLogDir.trim() || defaultLogDir;
                      if (target) {
                        invoke('open_in_explorer', { path: target }).catch(() => { });
                      }
                    }}
                    title="Open log folder in Explorer"
                  >
                    Open
                  </button>
                </div>
                <p style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: '6px', marginBottom: 0 }}>
                  Logs create/move/copy/delete/rename/zip events as daily files (mhfiles_YYYY-MM-DD.log) and auto-splits (_001, _002...) when exceeding max size.
                </p>
              </div>
              <div className="preference-item" style={{ marginTop: '8px', padding: '12px', borderRadius: '8px', border: '1px solid rgba(255, 255, 255, 0.08)', backgroundColor: 'rgba(15, 23, 42, 0.45)' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', color: '#f8fafc', fontSize: '0.9rem', fontWeight: 600 }}>
                    <input
                      type="checkbox"
                      checked={searchEnabled}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setSearchEnabled(checked);
                        if (!checked) {
                          setMftIndexEnabled(false);
                        }
                      }}
                    />
                    <span>{t('preferences.searchEnable', 'Enable Search Feature (Global File Search)')}</span>
                  </label>
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      marginLeft: '20px',
                      cursor: searchEnabled ? 'pointer' : 'not-allowed',
                      color: searchEnabled ? '#e2e8f0' : '#64748b',
                      fontSize: '0.86rem',
                      fontWeight: 500,
                      opacity: searchEnabled ? 1 : 0.6,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={searchEnabled && mftIndexEnabled}
                      disabled={!searchEnabled}
                      onChange={(e) => setMftIndexEnabled(e.target.checked)}
                    />
                    <span>{t('preferences.mftIndexEnable', 'Enable MFT Index (Instant Search - Requires Administrator)')}</span>
                  </label>

                  {/* MFT Change Monitor (Default OFF) */}
                  <div style={{ marginTop: '10px', paddingTop: '10px', borderTop: '1px solid rgba(255,255,255,0.08)' }}>
                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                        cursor: searchEnabled ? 'pointer' : 'not-allowed',
                        color: searchEnabled ? '#f1f5f9' : '#64748b',
                        fontSize: '0.86rem',
                        fontWeight: 600,
                        opacity: searchEnabled ? 1 : 0.6,
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={searchEnabled && mftChangeMonitorEnabled}
                        disabled={!searchEnabled}
                        onChange={(e) => setMftChangeMonitorEnabled(e.target.checked)}
                      />
                      <span>{t('preferences.mftChangeMonitorEnable', 'Enable MFT Change Monitor (Snapshot & Diff — Default: Off)')}</span>
                    </label>

                    {searchEnabled && mftChangeMonitorEnabled && (
                      <div style={{ marginLeft: '22px', marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <div style={{ fontSize: '0.78rem', color: '#94a3b8', fontWeight: 600 }}>
                          {t('preferences.mftChangeMonitorModeLabel', 'Monitoring Mode:')}
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '0.82rem', color: '#e2e8f0' }}>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '7px', cursor: 'pointer' }}>
                            <input
                              type="radio"
                              name="mftChangeMonitorMode"
                              checked={mftChangeMonitorMode === 'search'}
                              onChange={() => setMftChangeMonitorMode('search')}
                            />
                            <span>1. Search Result / Folder Snapshot Diff only</span>
                          </label>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '7px', cursor: 'pointer' }}>
                            <input
                              type="radio"
                              name="mftChangeMonitorMode"
                              checked={mftChangeMonitorMode === 'drive'}
                              onChange={() => setMftChangeMonitorMode('drive')}
                            />
                            <span>2. Full Drive MFT Snapshot Diff only (Noise-filtered)</span>
                          </label>
                          <label style={{ display: 'flex', alignItems: 'center', gap: '7px', cursor: 'pointer' }}>
                            <input
                              type="radio"
                              name="mftChangeMonitorMode"
                              checked={mftChangeMonitorMode === 'both'}
                              onChange={() => setMftChangeMonitorMode('both')}
                            />
                            <span>Both (1 + 2: Search/Folder & Full Drive Monitor)</span>
                          </label>
                        </div>

                        <div style={{ marginTop: '4px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' }}>
                            <span style={{ fontSize: '0.78rem', color: '#94a3b8', fontWeight: 600 }}>
                              Noise Exclusion Filters (one path pattern per line):
                            </span>
                            <button
                              type="button"
                              onClick={() => setMftExcludeText(DEFAULT_MFT_EXCLUDE_PATTERNS.join('\n'))}
                              style={{
                                fontSize: '0.72rem',
                                padding: '2px 7px',
                                borderRadius: '4px',
                                border: '1px solid rgba(148,163,184,0.3)',
                                background: '#1e293b',
                                color: '#cbd5e1',
                                cursor: 'pointer',
                              }}
                            >
                              Reset Defaults
                            </button>
                          </div>
                          <textarea
                            value={mftExcludeText}
                            onChange={(e) => setMftExcludeText(e.target.value)}
                            rows={4}
                            spellCheck={false}
                            style={{
                              width: '100%',
                              boxSizing: 'border-box',
                              background: '#0b0f19',
                              color: '#e2e8f0',
                              border: '1px solid rgba(255,255,255,0.12)',
                              borderRadius: '5px',
                              padding: '6px 8px',
                              fontFamily: 'Consolas, monospace',
                              fontSize: '0.76rem',
                              resize: 'vertical',
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </div>
                <p style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: '8px', marginBottom: 0, lineHeight: 1.45 }}>
                  {t('preferences.mftIndexDesc', 'Uncheck MFT Index to run without Administrator privileges (Instant Search & NTFS MFT indexing will be disabled; Standard folder search remains available). Uncheck Search to hide the Search view completely.')}
                </p>
              </div>
              <div className="preference-item">
                <span className="label-text">{t('preferences.columnsTitle')}</span>
                <div className="column-settings-list" style={{ marginTop: '10px', border: '1px solid rgba(255, 255, 255, 0.08)', borderRadius: '6px', backgroundColor: '#0b0f19' }}>
                  {columnSettings.map((col, index) => (
                    <div key={col.key} style={{ display: 'flex', alignItems: 'center', padding: '8px 12px', borderBottom: index === columnSettings.length - 1 ? 'none' : '1px solid rgba(255, 255, 255, 0.06)', color: '#f8fafc' }}>
                      <input
                        type="checkbox"
                        checked={col.visible}
                        onChange={() => handleToggleColumn(col.key)}
                        style={{ marginRight: '12px' }}
                      />
                      <span style={{ flex: 1, fontSize: '0.9rem' }}>{columnLabels[col.key]}</span>
                      <div style={{ display: 'flex', gap: '4px' }}>
                        <button className="btn-mini" onClick={() => handleMoveColumn(index, 'up')} disabled={index === 0} style={{ backgroundColor: '#1e293b', color: '#94a3b8', border: '1px solid rgba(255, 255, 255, 0.1)', borderRadius: '4px', padding: '2px 6px', cursor: 'pointer' }}>▲</button>
                        <button className="btn-mini" onClick={() => handleMoveColumn(index, 'down')} disabled={index === columnSettings.length - 1} style={{ backgroundColor: '#1e293b', color: '#94a3b8', border: '1px solid rgba(255, 255, 255, 0.1)', borderRadius: '4px', padding: '2px 6px', cursor: 'pointer' }}>▼</button>
                      </div>
                    </div>
                  ))}
                </div>
                <p style={{ fontSize: '0.75rem', color: '#94a3b8', marginTop: '6px' }}>
                  {t('preferences.columnsDesc')}
                </p>
              </div>
            </>
          )}

          {activeTab === 'Folder' && (
            <>
              <div className="preference-item">
                <span className="label-text">{t('preferences.defaultStartFolder')}</span>
                <div className="input-group">
                  <input type="text" value={path} readOnly />
                  <button className="btn-secondary" onClick={handleBrowse} style={{ padding: '4px 12px' }}>{t('preferences.browse')}</button>
                </div>
              </div>

              {renderFolderList(t('preferences.editableFolders'), editable, handleAddEditableFolder, (f) => handleRemoveFolderList(f, editable, setEditable))}
              {renderFolderList(t('preferences.readonlyFolders'), readonly, handleAddReadonlyFolder, (f) => handleRemoveFolderList(f, readonly, setReadonly))}
            </>
          )}

          {activeTab === 'Apps' && (
            <>
              <div className="pref-apps-header">
                <div>
                  <div className="label-text" style={{ fontSize: '0.95rem', color: '#f8fafc' }}>
                    {t('preferences.appsTitle', 'Double-Click File Open Action')}
                  </div>
                  <div style={{ fontSize: '0.8rem', color: '#94a3b8', marginTop: '3px' }}>
                    {t('preferences.appsDesc', 'Choose whether each file type opens in MHFiles Built-in App or Windows Default App when double-clicked.')}
                  </div>
                </div>
                <div className="pref-apps-bulk">
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '4px 10px', fontSize: '0.78rem' }}
                    onClick={() => {
                      setUsePdfWorker(true);
                      setUseImageViewer(true);
                      setUseVideoPlayer(true);
                      setUseMarkdownEditor(true);
                      setUseExcelViewer(true);
                      setUseZipViewer(true);
                    }}
                  >
                    {t('preferences.allBuiltIn', 'All Built-in')}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ padding: '4px 10px', fontSize: '0.78rem' }}
                    onClick={() => {
                      setUsePdfWorker(false);
                      setUseImageViewer(false);
                      setUseVideoPlayer(false);
                      setUseMarkdownEditor(false);
                      setUseExcelViewer(false);
                      setUseZipViewer(false);
                    }}
                  >
                    {t('preferences.allWindowsDefault', 'All Windows Default')}
                  </button>
                </div>
              </div>

              <div className="pref-apps-list">
                {[
                  {
                    key: 'pdf',
                    icon: '📄',
                    title: t('preferences.appPdf', 'PDF Documents'),
                    exts: '.pdf',
                    builtInLabel: 'PDF Viewer',
                    value: usePdfWorker,
                    setter: setUsePdfWorker,
                  },
                  {
                    key: 'image',
                    icon: '🖼️',
                    title: t('preferences.appImage', 'Images'),
                    exts: '.png, .jpg, .webp, .gif, .bmp, .svg ...',
                    builtInLabel: 'Image Viewer',
                    value: useImageViewer,
                    setter: setUseImageViewer,
                  },
                  {
                    key: 'video',
                    icon: '🎬',
                    title: t('preferences.appVideo', 'Videos'),
                    exts: '.mp4, .mkv, .webm, .mov, .avi ...',
                    builtInLabel: 'Video Player',
                    value: useVideoPlayer,
                    setter: setUseVideoPlayer,
                  },
                  {
                    key: 'markdown',
                    icon: '📝',
                    title: t('preferences.appMarkdown', 'Markdown & Text'),
                    exts: '.md, .txt, .log, .json, .xml ...',
                    builtInLabel: 'MD Editor',
                    value: useMarkdownEditor,
                    setter: setUseMarkdownEditor,
                  },
                  {
                    key: 'excel',
                    icon: '📊',
                    title: t('preferences.appExcel', 'Excel & Spreadsheets'),
                    exts: '.xlsx, .xls, .xlsm, .xlsb, .ods, .csv, .tsv',
                    builtInLabel: 'Excel Preview',
                    value: useExcelViewer,
                    setter: setUseExcelViewer,
                  },
                  {
                    key: 'zip',
                    icon: '📦',
                    title: t('preferences.appZip', 'ZIP Archives'),
                    exts: '.zip',
                    builtInLabel: 'ZIP Viewer',
                    value: useZipViewer,
                    setter: setUseZipViewer,
                  },
                ].map((item) => (
                  <div key={item.key} className="pref-app-row">
                    <div className="pref-app-info">
                      <span className="pref-app-icon">{item.icon}</span>
                      <div style={{ minWidth: 0 }}>
                        <div className="pref-app-title">{item.title}</div>
                        <div className="pref-app-exts">{item.exts}</div>
                      </div>
                    </div>
                    <div className="pref-app-toggle">
                      <button
                        type="button"
                        className={`pref-app-toggle-btn ${item.value ? 'active-builtin' : ''}`}
                        onClick={() => item.setter(true)}
                      >
                        {item.builtInLabel}
                      </button>
                      <button
                        type="button"
                        className={`pref-app-toggle-btn ${!item.value ? 'active-system' : ''}`}
                        onClick={() => item.setter(false)}
                      >
                        {t('preferences.windowsDefault', 'Windows Default')}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
        <div className="preference-footer">
          <button className="btn-secondary" onClick={onClose}>{t('preferences.cancel')}</button>
          <button className="btn-primary" onClick={handleSave}>{t('preferences.saveChanges')}</button>
        </div>
      </div>

      {/* Custom Alert Modal */}
      {alertMessage && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(15,23,42,0.6)', zIndex: 100000, display: 'flex', alignItems: 'center', justifyContent: 'center', animation: 'fadeIn 0.2s ease' }}>
          <div style={{ backgroundColor: '#ffffff', padding: '24px', borderRadius: '12px', minWidth: '320px', maxWidth: '400px', boxShadow: '0 20px 25px -5px rgba(0,0,0,0.1), 0 8px 10px -6px rgba(0,0,0,0.1)' }}>
            <h3 style={{ marginTop: 0, marginBottom: '12px', color: '#0f172a', fontSize: '1.2rem', fontWeight: 600 }}>{alertMessage.title}</h3>
            <p style={{ color: '#475569', marginBottom: '24px', fontSize: '0.95rem', lineHeight: '1.5' }}>{alertMessage.message}</p>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button className="btn-primary" onClick={() => setAlertMessage(null)}>OK</button>
            </div>
          </div>
        </div>
      )}

      {/* Custom Confirm Modal */}
      {confirmAction && (
        <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(15,23,42,0.6)', zIndex: 100000, display: 'flex', alignItems: 'center', justifyContent: 'center', animation: 'fadeIn 0.2s ease' }}>
          <div style={{ backgroundColor: '#ffffff', padding: '24px', borderRadius: '12px', minWidth: '320px', maxWidth: '400px', boxShadow: '0 20px 25px -5px rgba(0,0,0,0.1), 0 8px 10px -6px rgba(0,0,0,0.1)' }}>
            <h3 style={{ marginTop: 0, marginBottom: '12px', color: '#0f172a', fontSize: '1.2rem', fontWeight: 600 }}>{confirmAction.title}</h3>
            <p style={{ color: '#475569', marginBottom: '24px', fontSize: '0.95rem', lineHeight: '1.5' }}>{confirmAction.message}</p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
              <button className="btn-secondary" onClick={() => setConfirmAction(null)}>Cancel</button>
              <button className="btn-primary" onClick={() => { confirmAction.onConfirm(); setConfirmAction(null); }}>Continue</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}