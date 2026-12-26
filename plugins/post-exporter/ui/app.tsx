import { useEffect, useState, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { LegacyExporterApp } from './legacy-exporter-app.js';
import { LibraryApp } from './library-app.js';

const UI_MODE_STORAGE_KEY = 'wb_post_library_ui_mode_v1';

type ExporterUiMode = 'library' | 'legacy';

function readInitialMode(): ExporterUiMode {
  try {
    const saved =
      typeof window !== 'undefined' ? window.localStorage?.getItem(UI_MODE_STORAGE_KEY) : null;
    if (saved === 'legacy') return 'legacy';
  } catch {
    // ignore storage errors
  }
  return 'library';
}

function RootApp(): ReactElement {
  const [uiMode, setUiMode] = useState<ExporterUiMode>(readInitialMode);

  useEffect(() => {
    try {
      window.localStorage?.setItem(UI_MODE_STORAGE_KEY, uiMode);
    } catch {
      // ignore
    }
  }, [uiMode]);

  if (uiMode === 'legacy') {
    return <LegacyExporterApp onSwitchToLibrary={() => setUiMode('library')} />;
  }
  return <LibraryApp onSwitchToLegacy={() => setUiMode('legacy')} />;
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(<RootApp />);
}
