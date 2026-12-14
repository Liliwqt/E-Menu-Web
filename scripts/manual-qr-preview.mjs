/** Local browser fixture. In-memory HTTP responses are supplied by Playwright.
 * No Firebase/Android emulator, account, database or provider connection is used.
 * Run node scripts/manual-qr-preview.mjs, then verify-manual-qr-browser.js in Playwright.
 */
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';

const auth = `import React,{createContext,useContext,useState} from 'react';
import {can as allowed} from '../lib/permissions';
const C=createContext(null);
export function AuthProvider({children}) {
 const [role,setRole]=useState('owner'),[branch,setBranch]=useState('branch-main');
 window.__manualFixture={setRole,setBranch};
 const value={user:{uid:role,email:role+'@example.test'},role,can:cap=>allowed(role,cap),
  workspace:{companyId:'company-fixture',branchId:branch,branchName:branch==='branch-main'?'Main branch':'Second branch'}};
 return <C.Provider value={value}>{children}</C.Provider>;
}
export const useAuth=()=>useContext(C);`;

const entry = `import React from 'react';import {createRoot} from 'react-dom/client';
import {BrowserRouter} from 'react-router-dom';import ManualQrPage from './pages/ManualQrPage';
import {ThemeProvider} from './context/ThemeContext';import {AuthProvider,useAuth} from './context/AuthContext';
import {CAP} from './lib/permissions';import './styles/tokens.css';import './styles/base.css';
function Fixture(){const a=useAuth();return a.can(CAP.MANAGE_MANUAL_QR)?<ManualQrPage/>:<p>Access denied</p>}
createRoot(document.getElementById('root')).render(<BrowserRouter><ThemeProvider><AuthProvider><Fixture/></AuthProvider></ThemeProvider></BrowserRouter>);`;

const server = await createServer({ configFile: false, root: process.cwd(),
  server: { host: '127.0.0.1', port: 5191, strictPort: true },
  define: { 'import.meta.env.VITE_API_BASE_URL': JSON.stringify('http://127.0.0.1:5191') },
  plugins: [{ name: 'manual-qr-isolated-fixture', enforce: 'pre', transform(code, id) {
    if (id.endsWith('/src/main.jsx')) return entry;
    if (id.endsWith('/src/context/AuthContext.jsx')) return auth;
    if (id.endsWith('/src/context/BranchDataContext.jsx')) return `import {useAuth} from './AuthContext';export function useBranchData(){return {branchId:useAuth().workspace.branchId}}`;
    if (id.endsWith('/src/lib/firebase.js')) return `export async function fetchWithAppCheck(url,options){if(new URL(url).origin!=='http://127.0.0.1:5191')throw Error('Fixture blocks external destination');return fetch(url,options)}`;
    if (id.endsWith('/src/lib/paymentApi.js')) return `export async function reauthenticatePaymentSetup(password){if(password!=='fixture-password')throw Error('Incorrect password')}`;
  } }, react()],
});
await server.listen();
console.log('Isolated manual QR fixture: http://127.0.0.1:5191/manual-qr/branch-main (no external services)');
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => { await server.close(); process.exit(0); });
