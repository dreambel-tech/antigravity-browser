import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/figtree';
import '../styles/main.scss';
import { SidePanelApp } from './SidePanelApp';

const rootElement = document.getElementById('root');
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <SidePanelApp />
    </StrictMode>
  );
}
