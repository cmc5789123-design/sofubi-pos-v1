import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './style.css'

// 啟動整個 POS 應用程式。
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode><App /></React.StrictMode>
)
