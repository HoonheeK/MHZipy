import React, { useEffect, useState, useCallback } from 'react';
import { appConfigDir, join } from '@tauri-apps/api/path';
import { readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useTranslation } from 'react-i18next';
import { ensureDir } from '../utils/fileOps';
import PreferenceDialog from './PreferenceDialog';

interface StoredConfig {
  defaultPath?: string;
  quickAccess?: string[];
  editableFolders?: string[];
  readonlyFolders?: string[];
  columnSettings?: { key: string; visible: boolean }[];
  language?: string;
  usePdfWorker?: boolean;
  useImageViewer?: boolean;
  useVideoPlayer?: boolean;
  licenseEmail?: string;
  licenseCode?: string;
  disableUpdateCheck?: boolean;
  pdfExportPath?: string;
  [key: string]: any;
}

export const PreferenceWindow: React.FC = () => {
  const { i18n } = useTranslation();
  const [config, setConfig] = useState<StoredConfig | null>(null);

  const handleClose = useCallback(() => {
    invoke('close_window').catch(() => getCurrentWindow().close());
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const configDir = await appConfigDir();
        const configPath = await join(configDir, 'config.json');
        const raw = await readTextFile(configPath);
        const parsed: StoredConfig = JSON.parse(raw);
        if (!cancelled) {
          if (parsed.language) {
            i18n.changeLanguage(parsed.language);
          }
          setConfig(parsed);
        }
      } catch {
        if (!cancelled) {
          setConfig({ defaultPath: 'C:', quickAccess: [] });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [i18n]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleClose]);

  const handleSave = useCallback(
    async (
      newDefault: string,
      newQuick?: string[],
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
      newUseVideoPlayer?: boolean
    ) => {
      const updates: StoredConfig = {
        defaultPath: newDefault,
        quickAccess: newQuick ?? config?.quickAccess ?? [],
        editableFolders: newEditable ?? config?.editableFolders ?? [],
        readonlyFolders: newReadonly ?? config?.readonlyFolders ?? [],
        columnSettings: newColumnSettings,
        language: newLanguage,
        usePdfWorker: newUsePdfWorker,
        useImageViewer: newUseImageViewer,
        useVideoPlayer: newUseVideoPlayer,
        licenseEmail: newLicenseEmail,
        licenseCode: newLicenseCode,
        disableUpdateCheck: newDisableUpdateCheck,
        pdfExportPath: newPdfExportPath,
      };

      try {
        const configDir = await appConfigDir();
        await ensureDir(configDir);
        const configPath = await join(configDir, 'config.json');
        let latest: StoredConfig = {};
        try {
          latest = JSON.parse(await readTextFile(configPath));
        } catch {}
        const merged = { ...latest, ...updates };
        await writeTextFile(configPath, JSON.stringify(merged, null, 2));
        await emit('mhz-config-updated', updates);
      } catch (err) {
        console.error('Failed to save preferences from standalone window:', err);
      }
    },
    [config]
  );

  if (!config) {
    return (
      <div
        style={{
          width: '100vw',
          height: '100vh',
          backgroundColor: '#0f172a',
          color: '#94a3b8',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: '13px',
          fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        }}
      >
        Loading preferences...
      </div>
    );
  }

  return (
    <PreferenceDialog
      isOpen={true}
      standalone={true}
      onClose={handleClose}
      initialDefaultPath={config.defaultPath}
      initialQuickAccessFolders={config.quickAccess}
      initialEditableFolders={config.editableFolders}
      initialReadonlyFolders={config.readonlyFolders}
      initialColumnSettings={config.columnSettings}
      initialLanguage={config.language}
      initialUsePdfWorker={config.usePdfWorker}
      initialUseImageViewer={config.useImageViewer}
      initialUseVideoPlayer={config.useVideoPlayer}
      initialLicenseEmail={config.licenseEmail}
      initialLicenseCode={config.licenseCode}
      initialDisableUpdateCheck={config.disableUpdateCheck}
      initialPdfExportPath={config.pdfExportPath}
      onSave={handleSave}
    />
  );
};

export default PreferenceWindow;
