/** Actual portal pages with in-memory service adapters for visual review.
 * Localhost only. No emulators, credentials, provider calls, or persistent writes.
 * This is a review harness, not a build/deployment entry point.
 */
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
const fixture = `
export const now=Date.now();
const date=d=>new Date(d).toLocaleDateString('en-CA');
export const billing={plan:'premium',subscriptionStatus:'active',periodStartAt:now-86400000,periodEndAt:now+25*86400000};
export const workspace={companyId:'company-fixture',companyName:'Touch sample business',branchId:'branch-main',branchName:'Main branch',role:'owner',onboardingComplete:true,branches:{'branch-main':{branchId:'branch-main',name:'Main branch',location:'Cebu City'},'branch-second':{branchId:'branch-second',name:'Second branch',location:'Cebu City'}}};
export const categories={Drinks:{coffee:{name:'Signature coffee with oat milk and house-made caramel',description:'Freshly prepared. Available in three sizes.',price:100,available:true,sizes:{Medium:{priceModifier:0},Large:{priceModifier:20},'Extra large':{priceModifier:40}}},tea:{name:'Iced tea',price:80,available:false,sizes:{Medium:{priceModifier:0}}}},Snacks:{sandwich:{name:'Grilled vegetable sandwich',price:150,available:true,sizes:{Medium:{priceModifier:0}}}}};
export const inventory={Drinks:{coffee:{sizes:{Medium:{stock:24},Large:{stock:4},'Extra large':{stock:0}}},tea:{sizes:{Medium:{stock:0}}}},Snacks:{sandwich:{sizes:{Medium:{stock:15}}}}};
const payments=[['MANUAL_QR','CUSTOMER_REPORTED_PAID'],['COUNTER','PAY_AT_COUNTER'],['QRPH','PAID_CONFIRMED'],['QRPH','REFUND_PENDING'],['QRPH','REFUNDED'],[]];
export const logs=Object.fromEntries(Array.from({length:30},(_,i)=>{
 const [paymentMethod,paymentStatus]=payments[i%payments.length];
 const orderNumber='CAFE'+String(i).padStart(4,'0');
 const orderId=orderNumber.toLowerCase()+'-1111-4444-8888-111111111111';
 const total=100+(i%4)*50;
 return [orderId,{orderId,orderNumber,orderSource:'android_kiosk',customerName:i===0?'Customer with a longer name for the portrait layout':'Sample customer '+(i+1),timestamp:now-i*3600000,orderTimestamp:now-i*3600000,status:'completed',paymentStatus,paymentMethod,total,totalAmount:total,items:[{name:'Signature coffee with oat milk and house-made caramel',itemId:'coffee',category:'Drinks',size:'Medium',quantity:1,price:total}]}];
}));
export const daily=Object.fromEntries(Array.from({length:35},(_,i)=>[date(now-i*86400000),{orders:12+i%8,revenue:1200+i%8*150,averageOrderValue:120,products:{coffee:{quantity:12,revenue:1200}},hourly:Object.fromEntries(Array.from({length:12},(_,j)=>[j+8,{orders:j%4+1,revenue:(j%4+1)*100}]))}]));
export const analytics={daily,weekly:{},monthly:{},hourly:{},summary:{totalOrders:520,totalRevenue:62000},products:{coffee:{name:'Signature coffee',quantity:120,revenue:12000}},statistics:{}};
export const branch={categories,inventory,logs,analytics,deletedLogs:{},analyticsExclusions:{},lifecycle:{status:'active'},kiosks:{'device-one':{name:'Ordering tablet',deviceName:'Ordering tablet',isActive:true,lastSeen:now-60000},'device-two':{name:'Spare tablet',deviceName:'Spare tablet',isActive:false,lastSeen:now-86400000}},users:{owner:{role:'owner',name:'Sample owner',email:'owner@example.test'},manager:{role:'manager',name:'Sample manager',email:'manager@example.test'},staff:{role:'staff',name:'Sample staff',email:'staff@example.test'}}};
export const tree={'company-fixture':{branches:{'branch-main':branch,'branch-second':branch}},billingEntitlements:{'company-fixture':{'branch-main':billing,'branch-second':billing}},users:{owner:{workspace}}};
export function read(path){return path.split('/').filter(Boolean).reduce((v,k)=>v?.[k],tree)??null}
export function denied(){window.__fixtureWrites=(window.__fixtureWrites||0)+1;throw Error('Visual fixture refuses mutations')}
`;
const auth = `import React,{createContext,useContext,useState,useMemo} from 'react';
import {can as allowed,CAP} from '../lib/permissions';import {workspace as ws} from '/__ui-fixture.js';
const C=createContext(null);export function AuthProvider({children}){
 const publicRoute=['/','/about','/pricing','/contact','/help','/terms','/privacy','/cookies','/acceptable-use','/refund-policy'].includes(location.pathname);
 const [role,setRole]=useState(publicRoute?null:'owner');
 const user=useMemo(()=>role?{uid:role,email:role+'@example.test',getIdToken:async()=>'fixture-token'}:null,[role]);
 const workspace=useMemo(()=>location.pathname==='/setup'?null:{...ws,role},[role]);
 window.__designFixture={setRole,manualQrAvailable:!!CAP.MANAGE_MANUAL_QR};
 const value={user,role,workspace,isAuthenticated:!!user,initialLoading:false,workspaceLoaded:true,workspaceStatus:'ready',nickname:'Sample owner',nicknameLoaded:true,can:cap=>allowed(role,cap),setWorkspaceFromProps:()=>{},logout:async()=>setRole(null),login:async()=>{},register:async()=>{},loginWithGoogle:async()=>{},forgotPassword:async()=>true,error:null,loading:false,updateNickname:async()=>false,changePassword:async()=>false};
 return <C.Provider value={value}>{children}</C.Provider>;
}export const useAuth=()=>useContext(C);`;
const sdk = `import {read,denied} from '/__ui-fixture.js';
export const ref=(db,path)=>path;const snap=(path)=>({val:()=>read(path),exists:()=>read(path)!==null,key:path.split('/').pop(),child:key=>snap(path+'/'+key),forEach:fn=>Object.keys(read(path)||{}).forEach(key=>fn(snap(path+'/'+key)))});
const listeners=new Map();
export const onValue=(path,next)=>{
 const emit=()=>next(snap(path));
 listeners.set(next,{path,emit});
 queueMicrotask(()=>{if(listeners.has(next))emit()});
 return ()=>off(path,'value',next);
};
export const off=(path,event,next)=>listeners.delete(next);
window.simulateRefund=orderId=>{
 for(const {path,emit} of listeners.values())if(path.endsWith('/logs')){
   read(path)[orderId].paymentStatus='REFUND_PENDING';
   emit();
 }
};
export const get=async path=>snap(path);export const getDatabase=()=>({});
export const set=denied,update=denied,push=denied,remove=denied,runTransaction=denied;export const serverTimestamp=()=>Date.now();`;
const firebase = `import {read,workspace} from '/__ui-fixture.js';
export const auth={currentUser:{uid:'owner',getIdToken:async()=>'fixture-token'}},database={},firebaseApp={},firebaseConfig={};
export function setBranchContext(){};export const branchDataPath=b=>'company-fixture/branches/'+b;
export const dbUrl=p=>'http://127.0.0.1:5192/fixture-db/'+p+'.json';
export async function provisionAuthAccount(){throw Error('Visual fixture refuses account creation')}
export async function fetchWithAppCheck(url,options={}){
 const u=new URL(url);const method=options.method||'GET';
 if(u.origin!=='http://127.0.0.1:5192')throw Error('Fixture blocks external destinations');
 if(u.pathname.startsWith('/fixture-db/')&&method==='GET')return new Response(JSON.stringify(read(decodeURIComponent(u.pathname.slice(12,-5)))));
 if(u.pathname==='/api/lifecycle/activity')return new Response('{}');
 if(u.pathname==='/api/payments/merchant/status')return new Response(JSON.stringify({status:'unavailable',onboardingAvailable:false,checkoutAvailable:false,message:'PayMongo setup is unavailable. Try again later.'}));
 if(u.pathname.startsWith('/api/payments/manual-qr')&&method==='GET')return new Response(JSON.stringify({enabled:false,revision:0,label:'',accountName:'',image:null}));
 throw Error('Visual fixture refuses this request');
}`;
const live = `import React,{createContext,useContext} from 'react';const C=createContext(null);const noop=()=>{};const v={feedItems:[],latestAnalysis:null,preparingBriefing:null,generating:false,error:null,handoffComplete:true,notificationOpen:false,activeBranch:'branch-main',hasData:true,showNotification:noop,setNotificationOpen:noop,setBranchData:noop,generateLiveReport:noop};export function LiveAnalystProvider({children}){return <C.Provider value={v}>{children}</C.Provider>}export const useLiveAnalyst=()=>useContext(C);`;
const server = await createServer({ configFile:false,root:process.cwd(),server:{host:'127.0.0.1',port:5192,strictPort:true},
 define:{'import.meta.env.VITE_API_BASE_URL':JSON.stringify('http://127.0.0.1:5192')},
 plugins:[{name:'isolated-portal-design',enforce:'pre',resolveId(id){if(id==='firebase/database')return '\0fixture-database';if(id==='/__ui-fixture.js')return '\0ui-fixture'},load(id){if(id==='\0fixture-database')return sdk;if(id==='\0ui-fixture')return fixture},transform(code,id){
 if(id.endsWith('/src/context/AuthContext.jsx'))return auth;
 if(id.endsWith('/src/lib/firebase.js'))return firebase;
 if(id.endsWith('/src/context/LiveAnalystProvider.jsx'))return live;
 if(id.endsWith('/src/hooks/useAnalyticsProcessor.js'))return 'export function useAnalyticsProcessor(){}';
 if(id.endsWith('/src/hooks/useInventoryProcessor.js'))return 'export function useInventoryProcessor(){}';
 if(id.endsWith('/src/lib/aiAnalystService.js'))return `export async function generateAIAnalysis(){return {insight:{message:'Sample analysis for layout review. No provider request was sent.',action:'Review current stock.',priority:'LOW'},summary:'Sample analysis'}};export function clearAnalysisCache(){}`;
 }},react()],optimizeDeps:{exclude:['firebase/database']}});
await server.listen();console.log('Whole portal design fixture: http://127.0.0.1:5192/home/main-branch');
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{await server.close();process.exit(0)});
