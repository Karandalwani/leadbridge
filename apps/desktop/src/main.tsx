import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './styles.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

requestAnimationFrame(() => {
  const splash = document.getElementById('startup-splash');
  if (splash) {
    splash.classList.add('is-ready');
    setTimeout(() => splash.remove(), 280);
  }
});
