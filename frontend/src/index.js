import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import App from './App';
import reportWebVitals from './reportWebVitals';
import './i18n';
import './theme/theme.css';
import { loadInstitution } from './institution';
import StartupError from './components/StartupError';

const root = ReactDOM.createRoot(document.getElementById('root'));

// The institution's name (backend .env) is in many texts, so it is loaded before the app is shown.
// Without it: "Cannot connect to the server" with "Try again".
const start = async () => {
  try {
    await loadInstitution();
  } catch (err) {
    console.error('Could not load the institution settings', err);
    root.render(<StartupError onRetry={start} />);
    return;
  }
  root.render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
};
start();

// If you want to start measuring performance in your app, pass a function
// to log results (for example: reportWebVitals(console.log))
// or send to an analytics endpoint. Learn more: https://bit.ly/CRA-vitals
reportWebVitals();
