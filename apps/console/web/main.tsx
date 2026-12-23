import '@fontsource/public-sans/400.css';
import '@fontsource/public-sans/700.css';
import '@fontsource/source-serif-4/400.css';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import './styles.css';

createRoot(document.getElementById('root')!).render(<App />);
