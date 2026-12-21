import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './index.css'
import { createTauriApi, notifyWindowReady } from './tauriBridge'

if (!window.wvd) {
  window.wvd = createTauriApi()
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)

// Reveal the native window on the next frame so there is zero white flash
requestAnimationFrame(() => {
  notifyWindowReady()
})
