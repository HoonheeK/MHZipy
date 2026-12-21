import React, { Suspense, lazy } from "react";
import ReactDOM from "react-dom/client";
import "./i18n";

const App = lazy(() => import("./App"));
const MarkdownEditorHost = lazy(() => import("./MarkdownEditor/MarkdownEditorHost"));
const ImageViewer = lazy(() => import("./ImageViewer/ImageViewer"));
const VideoPlayer = lazy(() => import("./VideoPlayer/VideoPlayer"));
const ZipViewer = lazy(() => import("./ZipViewer/ZipViewer"));
const PropertiesWindow = lazy(() => import("./PropertiesDialog/PropertiesWindow"));
const PowerShellManager = lazy(() => import("./PowerShellManager/PowerShellManager"));
const PreferenceWindow = lazy(() => import("./Menu/PreferenceWindow"));
const ExcelViewer = lazy(() => import("./ExcelViewer/ExcelViewer"));

const params = new URLSearchParams(window.location.search);
const view = params.get('view') || (window as any).__INITIAL_VIEW__;
const isMarkdownEditor = view === 'markdown-editor';
const isImageViewer = view === 'image-viewer';
const isVideoPlayer = view === 'video-player';
const isZipViewer = view === 'zip-viewer';
const isPropertiesWindow = view === 'properties';
const isPowerShellManager = view === 'powershell-manager';
const isPreferencesWindow = view === 'preferences';
const isExcelViewer = view === 'excel-viewer';
const propertiesPaths: string[] = (() => {
  if (Array.isArray((window as any).__INITIAL_PROPERTIES_PATHS__)) {
    return (window as any).__INITIAL_PROPERTIES_PATHS__;
  }
  const raw = params.get('paths');
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
})();
const filePath = params.get('filePath') || (window as any).__INITIAL_FILE_PATH__ || '';
const workingDir = params.get('workingDir') || (window as any).__INITIAL_WORKING_DIR__ || '';
const scriptFilePath = params.get('scriptFilePath') || (window as any).__INITIAL_SCRIPT_FILE_PATH__ || '';
const appExePath = params.get('appExePath') || (window as any).__INITIAL_APP_EXE_PATH__ || '';
const runnerMode = params.get('runnerMode') === '1' || !!(window as any).__INITIAL_RUNNER_MODE__;
const runId = params.get('runId') || (window as any).__INITIAL_RUN_ID__ || '';

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Suspense fallback={null}>
      {isMarkdownEditor ? (
        <MarkdownEditorHost initialFilePath={filePath} />
      ) : isImageViewer ? (
        <ImageViewer initialFilePath={filePath} />
      ) : isVideoPlayer ? (
        <VideoPlayer initialFilePath={filePath} />
      ) : isZipViewer ? (
        <ZipViewer initialFilePath={filePath} />
      ) : isPropertiesWindow ? (
        <PropertiesWindow initialPaths={propertiesPaths} />
      ) : isPowerShellManager ? (
        <PowerShellManager
          initialWorkingDir={workingDir}
          initialScriptFilePath={scriptFilePath}
          initialAppExePath={appExePath}
          runnerMode={runnerMode}
          runId={runId}
        />
      ) : isPreferencesWindow ? (
        <PreferenceWindow />
      ) : isExcelViewer ? (
        <ExcelViewer initialFilePath={filePath} />
      ) : (
        <App />
      )}
    </Suspense>
  </React.StrictMode>,
);

