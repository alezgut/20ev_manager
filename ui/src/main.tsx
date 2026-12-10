import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/tokens.css';
import './styles/global.css';
import './styles/cards.css';
import './styles/popups.css';
import './styles/replayer.css';
import './styles/views.css';
import './styles/bulochka.css';
import './styles/hud.css';
import { I18nProvider } from './i18n';
import { ThemeProvider } from './theme';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { DetachedHandWindow } from './components/hand/DetachedHandWindow';
import { DetachedPopupWindow } from './components/popups/DetachedPopupWindow';
import { HudOverlay } from './components/hud/HudOverlay';
import { DetachedBulochkaAskWindow } from './components/bulochka/DetachedBulochkaAskWindow';

const popoutMode =
  typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('popout') : null;
const isDetachedHand = popoutMode === 'hand';
const isDetachedPopup = popoutMode === 'popup';
const isHudOverlay =
  typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('hud') === '1';
const isDetachedBulochkaAsk = popoutMode === 'bulochka-ask';
const rootScopeLabel = isHudOverlay
  ? 'HUD Overlay'
  : isDetachedHand
  ? 'Hand Window'
  : isDetachedPopup
    ? 'Popup Window'
    : isDetachedBulochkaAsk
      ? 'Bulochka Ask Window'
      : 'Main Workspace';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary scopeLabel="Root">
      <ThemeProvider>
        <I18nProvider>
          <ErrorBoundary scopeLabel={rootScopeLabel}>
            {isHudOverlay ? (
              <HudOverlay />
            ) : isDetachedHand ? (
              <DetachedHandWindow />
            ) : isDetachedPopup ? (
              <DetachedPopupWindow />
            ) : isDetachedBulochkaAsk ? (
              <DetachedBulochkaAskWindow />
            ) : (
              <App />
            )}
          </ErrorBoundary>
        </I18nProvider>
      </ThemeProvider>
    </ErrorBoundary>
  </React.StrictMode>
);
