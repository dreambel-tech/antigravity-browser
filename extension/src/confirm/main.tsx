import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/figtree';
import 'material-symbols/rounded.css';
import '../styles/main.scss';
import { ConfirmWindow } from './ConfirmWindow';

const rootElement = document.getElementById('root');
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <ConfirmWindow />
    </StrictMode>
  );
}
