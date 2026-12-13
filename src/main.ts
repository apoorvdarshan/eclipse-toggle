import './styles/base.css';
import { createEclipse } from './core/app';

const container = document.getElementById('app');
if (!container) throw new Error('[eclipse] #app container missing');
createEclipse(container).catch((err: unknown) => console.error('[eclipse] failed to start', err));