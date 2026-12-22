import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { loadViewConfig } from './useFilterText';
import './styles.css';

// Read the view config before the first render, so rows hidden by an
// `--exclude` seed never flash into the table.
loadViewConfig().then((config) => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary
        fallback={(error) => (
          <div id="empty">
            <span className="error">the netbridge UI ran into an error: {error.message}</span>
            <br />
            <button type="button" onClick={() => location.reload()}>
              reload
            </button>
          </div>
        )}
      >
        <App config={config} />
      </ErrorBoundary>
    </StrictMode>
  );
});
