import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import LockGate from './components/LockGate'
import './index.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <LockGate>
      <App />
    </LockGate>
  </React.StrictMode>
)