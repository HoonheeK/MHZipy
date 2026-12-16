import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

export interface MarhHubProvenanceInfo {
  id: string;
  projectSpaceId: string;
  projectName: string;
  messageId: string;
  provider: string;
  kind: string;
  senderName: string;
  senderAddress: string;
  senderOrg: string;
  subject: string;
  messageReceivedAt: string;
  originalFileName: string;
  savedFilePath: string;
  savedFolderPath: string;
  reviewMemo: string;
  ingestedAt: string;
}

export interface MarhHubProjectSpace {
  id: string;
  name: string;
  code: string;
  mhzipyRootFolder: string;
}

export function normalizeWinPathKey(p: string): string {
  return p.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

export async function lookupFolderProvenance(folderPath: string): Promise<Record<string, MarhHubProvenanceInfo>> {
  if (!folderPath || folderPath === 'My PC') return {};
  try {
    return await invoke<Record<string, MarhHubProvenanceInfo>>('marhhub_lookup_folder_provenance', {
      folderPath,
    });
  } catch {
    return {};
  }
}

export async function listMarhHubProjectSpaces(): Promise<MarhHubProjectSpace[]> {
  try {
    return await invoke<MarhHubProjectSpace[]>('marhhub_list_project_spaces');
  } catch {
    return [];
  }
}

export async function sendFilesViaMarhHub(paths: string[], subject?: string, body?: string): Promise<string> {
  return invoke<string>('marhhub_send_mail', { paths, subject: subject ?? null, body: body ?? null });
}

export async function safePackageAndSendViaMarhHub(
  paths: string[],
  archiveName: string,
  password?: string,
  subject?: string
): Promise<string> {
  return invoke<string>('marhhub_safe_package_and_send', {
    paths,
    archiveName,
    password: password && password.trim() ? password.trim() : null,
    subject: subject ?? null,
  });
}

export async function openSourceMailInMarhHub(messageId: string, subject?: string): Promise<string> {
  return invoke<string>('marhhub_open_message', { messageId, subject: subject ?? null });
}

export async function registerMarhHubProjectFolder(folderPath: string, suggestedName?: string): Promise<string> {
  return invoke<string>('marhhub_register_project_folder', {
    folderPath,
    suggestedName: suggestedName ?? null,
  });
}

interface SafePackageMarhHubModalProps {
  open: boolean;
  paths: string[];
  onClose: () => void;
  onError: (message: string) => void;
}

function generateStrongPassword(length = 12): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
  let out = '';
  const arr = new Uint32Array(length);
  crypto.getRandomValues(arr);
  for (let i = 0; i < length; i++) {
    out += chars[arr[i] % chars.length];
  }
  return out;
}

export const SafePackageMarhHubModal: React.FC<SafePackageMarhHubModalProps> = ({
  open,
  paths,
  onClose,
  onError,
}) => {
  const [archiveName, setArchiveName] = useState('Shared_Package');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [copiedPw, setCopiedPw] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setPassword('');
    setShowPassword(false);
    setCopiedPw(false);
    setSubmitting(false);
    if (paths.length === 1) {
      const base = paths[0].replace(/\\+$/, '').split(/[\\/]/).pop() || 'Shared_Package';
      const stem = base.replace(/\.[^.]+$/, '') || base;
      setArchiveName(stem);
    } else if (paths.length > 1) {
      const parent = paths[0].replace(/\\+$/, '').split(/[\\/]/).slice(-2, -1)[0] || 'Shared_Package';
      setArchiveName(`${parent}_Package`);
    } else {
      setArchiveName('Shared_Package');
    }
  }, [open, paths]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting || paths.length === 0) return;
    setSubmitting(true);
    try {
      await safePackageAndSendViaMarhHub(paths, archiveName.trim() || 'Shared_Package', password);
      onClose();
    } catch (err) {
      onError(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(2, 6, 23, 0.72)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 3000,
      }}
      onClick={onClose}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') onClose();
      }}
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        style={{
          width: '440px',
          maxWidth: '92vw',
          backgroundColor: '#0f172a',
          border: '1px solid rgba(56, 189, 248, 0.35)',
          borderRadius: '10px',
          padding: '18px 20px',
          color: '#f8fafc',
          boxShadow: '0 20px 50px rgba(0,0,0,0.6)',
          display: 'flex',
          flexDirection: 'column',
          gap: '12px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h3 style={{ margin: 0, fontSize: '0.98rem', fontWeight: 600, color: '#38bdf8' }}>
            Safe Package &amp; Send via MarhHub
          </h3>
          <button
            type="button"
            onClick={onClose}
            style={{
              background: 'transparent',
              border: 'none',
              color: '#94a3b8',
              cursor: 'pointer',
              fontSize: '1.1rem',
              lineHeight: 1,
            }}
          >
            ×
          </button>
        </div>

        <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
          Packages <strong>{paths.length}</strong> selected item{paths.length > 1 ? 's' : ''} into a ZIP archive and opens MarhHub Mail Compose with the package attached.
        </div>

        <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '0.82rem' }}>
          <span style={{ color: '#cbd5e1' }}>Archive Name</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <input
              type="text"
              autoFocus
              value={archiveName}
              onChange={(e) => setArchiveName(e.target.value)}
              placeholder="Shared_Package"
              style={{
                flex: 1,
                backgroundColor: '#1e293b',
                color: '#f8fafc',
                border: '1px solid #334155',
                borderRadius: '6px',
                padding: '7px 10px',
                fontSize: '0.84rem',
              }}
            />
            <span style={{ color: '#64748b', fontSize: '0.8rem' }}>.zip</span>
          </div>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', fontSize: '0.82rem' }}>
          <span style={{ color: '#cbd5e1' }}>AES-256 Password (Optional)</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <input
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setCopiedPw(false);
              }}
              placeholder="Leave blank for unencrypted ZIP"
              style={{
                flex: 1,
                backgroundColor: '#1e293b',
                color: '#f8fafc',
                border: '1px solid #334155',
                borderRadius: '6px',
                padding: '7px 10px',
                fontSize: '0.84rem',
              }}
            />
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              style={{
                backgroundColor: '#1e293b',
                border: '1px solid #334155',
                color: '#cbd5e1',
                borderRadius: '6px',
                padding: '6px 8px',
                fontSize: '0.76rem',
                cursor: 'pointer',
              }}
            >
              {showPassword ? 'Hide' : 'Show'}
            </button>
            <button
              type="button"
              onClick={() => {
                const pw = generateStrongPassword(12);
                setPassword(pw);
                setShowPassword(true);
                setCopiedPw(false);
              }}
              style={{
                backgroundColor: '#1e293b',
                border: '1px solid #334155',
                color: '#38bdf8',
                borderRadius: '6px',
                padding: '6px 8px',
                fontSize: '0.76rem',
                cursor: 'pointer',
              }}
            >
              Generate
            </button>
          </div>
          {password.trim() && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: '2px' }}>
              <span style={{ fontSize: '0.74rem', color: '#94a3b8' }}>
                Encrypted with AES-256. Share the password separately.
              </span>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(password.trim());
                    setCopiedPw(true);
                  } catch {}
                }}
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: copiedPw ? '#4ade80' : '#38bdf8',
                  fontSize: '0.75rem',
                  cursor: 'pointer',
                  padding: '2px 4px',
                }}
              >
                {copiedPw ? 'Copied!' : 'Copy Password'}
              </button>
            </div>
          )}
        </label>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '6px' }}>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            style={{
              backgroundColor: 'transparent',
              border: '1px solid #334155',
              color: '#cbd5e1',
              borderRadius: '6px',
              padding: '7px 14px',
              fontSize: '0.82rem',
              cursor: 'pointer',
            }}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting}
            style={{
              backgroundColor: '#0284c7',
              border: 'none',
              color: '#ffffff',
              borderRadius: '6px',
              padding: '7px 14px',
              fontSize: '0.82rem',
              fontWeight: 600,
              cursor: submitting ? 'wait' : 'pointer',
              opacity: submitting ? 0.7 : 1,
            }}
          >
            {submitting ? 'Packaging...' : 'Package & Send in MarhHub'}
          </button>
        </div>
      </form>
    </div>
  );
};
