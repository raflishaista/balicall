import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import React from 'react';
import {act,create} from 'react-test-renderer';
import ts from 'typescript';
const require=createRequire(import.meta.url);
globalThis.IS_REACT_ACT_ENVIRONMENT=true;
const cooldownModule = { useRoomCodeCooldown: () => ({ message: '', handleLimit: () => false }) };
function fixture({enabled=true,user={employeeId:'qc-user',name:'QC'},failLogout=false,failPush=false}={}) {
  let logoutCalls=0,cleared=0,scope='initial',appLoads=0;
  globalThis.window={addEventListener(){},removeEventListener(){}};
  function Workspace(props){return React.createElement('button',{onClick:props.onLogout,disabled:props.logoutPending},'Workspace '+(props.authUser?.name||'local'));}
  const dependencies={react:React,'react/jsx-runtime':require('react/jsx-runtime'),'./App':{__esModule:true,default:Workspace},
    './api':{AUTH_EXPIRED_EVENT:'expired',setAuthCsrfToken(){},apiRequest:async(path)=>{
      if(path==='/auth/session')return {enabled,user};
      assert.equal(path,'/auth/logout');logoutCalls++;if(failLogout)throw Error('Network unavailable');return {success:true};
    }},'./accountScope':{setAccountScope:value=>{scope=value;}},
    './summaryHistory':{clearSummarySession:()=>{cleared++;}},
    './useRoomCodeCooldown': cooldownModule,
    './usePreferences':{usePreferences:()=>({preferences:{}})},
    './BalitowerLoading':{BalitowerLoading:()=>null},
    './pushNotifications':{disablePush:async()=>{if(failPush)throw Error('Push unavailable');}},
    'lucide-react':{AlertCircle:()=>null,Eye:()=>null,EyeOff:()=>null,Loader2:()=>null,LockKeyhole:()=>null,Mail:()=>null}};
  const source=readFileSync(new URL('../src/AuthGate.tsx',import.meta.url),'utf8');
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  const exports={};new Function('exports','require',code)(exports,name=>{if(name==='./App')appLoads++;return dependencies[name]||{};});
  return {AuthGate:exports.AuthGate,LoginPage:exports.LoginPage,Workspace,get appLoads(){return appLoads},get calls(){return logoutCalls},get cleared(){return cleared},get scope(){return scope}};
}
test('logout revokes the session and returns to login, even when push cleanup fails',async()=>{
  const f=fixture({failPush:true});let root;
  try{await act(async()=>{root=create(React.createElement(f.AuthGate));});
    const logout=root.root.findByType(f.Workspace).props.onLogout;assert.equal(typeof logout,'function');
    await act(async()=>Promise.all([logout(),logout()]));
    assert.equal(f.calls,1);assert.equal(f.cleared,1);assert.equal(f.scope,null);
    assert.equal(root.root.findAllByType(f.Workspace).length,0);
    assert.ok(root.root.findAllByType('form').length>0,'Login form should replace the workspace');
  }finally{await act(async()=>root?.unmount());}
});
test('logout failure keeps the account active and shows the error',async()=>{
  const f=fixture({failLogout:true});let root;
  try{await act(async()=>{root=create(React.createElement(f.AuthGate));});
    await act(async()=>root.root.findByType(f.Workspace).props.onLogout());
    assert.equal(f.cleared,0);assert.equal(f.scope,'qc-user');assert.equal(root.root.findAllByType(f.Workspace).length,1);
    assert.ok(root.root.findAllByProps({role:'alert'}).some(node=>node.children.includes('Network unavailable')));
  }finally{await act(async()=>root?.unmount());}
});
test('authentication disabled keeps local mode without pretending an account is signed in',async()=>{
  const f=fixture({enabled:false,user:null});let root;
  try{await act(async()=>{root=create(React.createElement(f.AuthGate));});assert.equal(root.root.findByType(f.Workspace).props.onLogout,undefined);}
  finally{await act(async()=>root?.unmount());}
});


test('login defers the workspace module until a session is accepted',async()=>{
 const f=fixture({user:null});let root;
 try{
  await act(async()=>{root=create(React.createElement(f.AuthGate));});
  assert.equal(f.appLoads,0);assert.ok(root.root.findAllByType('form').length);
  await act(async()=>root.root.findByType(f.LoginPage).props.onAuthenticated({enabled:true,user:{employeeId:'qc-user',name:'QC'}}));
  assert.equal(f.appLoads,1);assert.equal(root.root.findAllByType(f.Workspace).length,1);
 }finally{await act(async()=>root?.unmount());}
});

test('duplicate login attempt triggers active session popup, allowing cancel or force takeover', async () => {
  let loginPayloads = [];
  let simulateConflict = true;
  globalThis.window = { addEventListener() {}, removeEventListener() {}, localStorage: { setItem() {}, removeItem() {} } };
  const dependencies = {
    react: React,
    'react/jsx-runtime': require('react/jsx-runtime'),
    './App': { __esModule: true, default: () => null },
    './api': {
      AUTH_EXPIRED_EVENT: 'expired',
      setAuthCsrfToken() {},
      apiRequest: async (path, options) => {
        if (path === '/auth/session') return { enabled: true, user: null };
        if (path === '/auth/login') {
          const body = JSON.parse(options.body);
          loginPayloads.push(body);
          if (simulateConflict && !body.force) {
            const err = new Error('Akun ini sedang aktif di sesi atau perangkat lain.');
            err.status = 409;
            err.code = 'ACCOUNT_ALREADY_LOGGED_IN';
            err.data = { alreadyLoggedIn: true, employeeName: 'Tester' };
            throw err;
          }
          return { enabled: true, user: { employeeId: 'BT-99001', name: 'Tester' }, csrfToken: 'tok' };
        }
        throw new Error('Unknown path ' + path);
      }
    },
    './accountScope': { setAccountScope() {} },
    './summaryHistory': { clearSummarySession() {} },
    './useRoomCodeCooldown': cooldownModule,
    './usePreferences': { usePreferences: () => ({ preferences: {} }) },
    './BalitowerLoading': { BalitowerLoading: () => null },
    './pushNotifications': { disablePush: async () => {} },
    'lucide-react': { AlertCircle: () => null, Eye: () => null, EyeOff: () => null, Loader2: () => null, LockKeyhole: () => null, Mail: () => null }
  };
  const source = readFileSync(new URL('../src/AuthGate.tsx', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, name => dependencies[name] || {});

  let root;
  try {
    await act(async () => { root = create(React.createElement(exports.AuthGate)); });
    const inputs = root.root.findAllByType('input');
    const emailInput = inputs.find(i => i.props.type === 'email');
    const passInput = inputs.find(i => i.props.type === 'password');
    const form = root.root.findByType('form');

    // Enter credentials
    await act(async () => {
      emailInput.props.onChange({ target: { value: 'user@balitower.co.id' } });
      passInput.props.onChange({ target: { value: 'SecretPassword123' } });
    });

    // Submit form -> triggers 409 conflict
    await act(async () => {
      form.props.onSubmit({ preventDefault() {} });
    });

    assert.equal(loginPayloads.length, 1);
    assert.equal(loginPayloads[0].email, 'user@balitower.co.id');
    assert.equal(loginPayloads[0].force, undefined);

    // Popup modal should appear
    const dialog = root.root.findByProps({ role: 'dialog' });
    assert.ok(dialog, 'Conflict dialog must be rendered');
    assert.ok(dialog.props['aria-modal'], 'Should be a modal dialog');

    const forceBtn = root.root.findByProps({ className: 'login-conflict-force' });
    assert.ok(forceBtn, 'Force takeover button should be present');

    // Click force takeover button
    await act(async () => {
      await forceBtn.props.onClick();
    });

    assert.equal(loginPayloads.length, 2);
    assert.equal(loginPayloads[1].force, true);
  } finally {
    await act(async () => root?.unmount());
  }
});


test('invite link defaults unauthenticated user to guest join with pre-filled code and preserves room after login', async () => {
  globalThis.window = {
    location: { hash: '#/lobby?intent=join&code=ab12c', search: '' },
    addEventListener() {},
    removeEventListener() {},
    localStorage: { setItem() {}, removeItem() {} },
  };
  const dependencies = {
    react: React,
    'react/jsx-runtime': require('react/jsx-runtime'),
    './App': { __esModule: true, default: () => null },
    './api': {
      AUTH_EXPIRED_EVENT: 'expired',
      setAuthCsrfToken() {},
      apiRequest: async (path, options) => {
        if (path === '/auth/session') return { enabled: true, user: null };
        if (path === '/auth/guest') {
          const body = JSON.parse(options.body);
          return {
            enabled: true,
            user: { employeeId: 'GUEST-1', name: body.name, isGuest: true, guestRoomCode: 'AB12C' },
            csrfToken: 'guest-tok',
          };
        }
        if (path === '/auth/login') {
          return {
            enabled: true,
            user: { employeeId: 'BT-10492', name: 'Employee' },
            csrfToken: 'emp-tok',
          };
        }
        throw new Error('Unknown path ' + path);
      },
    },
    './accountScope': { setAccountScope() {} },
    './summaryHistory': { clearSummarySession() {} },
    './useRoomCodeCooldown': cooldownModule,
    './usePreferences': { usePreferences: () => ({ preferences: {} }) },
    './BalitowerLoading': { BalitowerLoading: () => null },
    './pushNotifications': { disablePush: async () => {} },
    'lucide-react': { AlertCircle: () => null, Eye: () => null, EyeOff: () => null, Loader2: () => null, LockKeyhole: () => null, Mail: () => null, User: () => null },
  };
  const source = readFileSync(new URL('../src/AuthGate.tsx', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, name => dependencies[name] || {});

  let root;
  try {
    let authedUser = null;
    await act(async () => {
      root = create(React.createElement(exports.LoginPage, {
        checking: false,
        serviceError: null,
        unavailable: false,
        onRetry: async () => {},
        onAuthenticated: s => { authedUser = s.user; },
      }));
    });

    // Defaults to guest mode with pre-filled uppercase code AB12C
    const inputs = root.root.findAllByType('input');
    assert.equal(inputs.some(i => i.props.value === 'AB12C'), true);

    // Switch to employee login and submit -> should redirect hash to #/lobby?intent=join&code=AB12C
    const switchBtn = root.root.findByProps({ className: 'login-guest-button' });
    await act(async () => {
      switchBtn.props.onClick();
    });
    const loginInputs = root.root.findAllByType('input');
    await act(async () => {
      loginInputs.find(i => i.props.type === 'email').props.onChange({ target: { value: 'emp@balitower.co.id' } });
      loginInputs.find(i => i.props.type === 'password').props.onChange({ target: { value: 'SecretPass123' } });
    });
    await act(async () => {
      await root.root.findByType('form').props.onSubmit({ preventDefault() {} });
    });
    assert.equal(authedUser?.employeeId, 'BT-10492');
    assert.equal(globalThis.window.location.hash, '#/lobby?intent=join&code=AB12C');
  } finally {
    await act(async () => root?.unmount());
  }
});

test('Portal BaliTower SSO button is hidden by default and preserves invite code & force takeover when enabled', async () => {
  const assignedUrls = [];
  globalThis.window = {
    location: {
      pathname: '/',
      search: '?portalConflict=1&portalEmail=nadia%40balitower.co.id&code=xy89z',
      hash: '#/lobby?intent=join&code=XY89Z',
      assign(url) { assignedUrls.push(url); },
    },
    history: { replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
    localStorage: { setItem() {}, removeItem() {} },
  };
  const dependencies = {
    react: React,
    'react/jsx-runtime': require('react/jsx-runtime'),
    './App': { __esModule: true, default: () => null },
    './api': { AUTH_EXPIRED_EVENT: 'expired', setAuthCsrfToken() {}, apiRequest: async () => ({ enabled: true, user: null }) },
    './accountScope': { setAccountScope() {} },
    './summaryHistory': { clearSummarySession() {} },
    './useRoomCodeCooldown': cooldownModule,
    './usePreferences': { usePreferences: () => ({ preferences: {} }) },
    './BalitowerLoading': { BalitowerLoading: () => null },
    './pushNotifications': { disablePush: async () => {} },
    'lucide-react': { AlertCircle: () => null, Eye: () => null, EyeOff: () => null, Loader2: () => null, LockKeyhole: () => null, Mail: () => null, User: () => null },
  };
  const source = readFileSync(new URL('../src/AuthGate.tsx', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, name => dependencies[name] || {});

  let root;
  try {
    // 1. Disabled by default -> button must not render
    await act(async () => {
      root = create(React.createElement(exports.LoginPage, {
        checking: false,
        serviceError: null,
        unavailable: false,
        onRetry: async () => {},
        onAuthenticated: () => {},
      }));
    });
    assert.equal(root.root.findAllByProps({ className: 'login-portal-button' }).length, 0);

    // 2. Enabled -> button renders AND conflict dialog triggers ?force=1 with inviteCode=XY89Z
    await act(async () => {
      root.update(React.createElement(exports.LoginPage, {
        checking: false,
        serviceError: null,
        unavailable: false,
        portalLoginEnabled: true,
        portalLoginLabel: 'Masuk dengan Portal BaliTower',
        onRetry: async () => {},
        onAuthenticated: () => {},
      }));
    });
    const portalButtons = root.root.findAllByProps({ className: 'login-portal-button' });
    assert.equal(portalButtons.length, 1);

    const forceBtn = root.root.findByProps({ className: 'login-conflict-force' });
    await act(async () => {
      forceBtn.props.onClick();
    });
    assert.equal(assignedUrls[0], '/api/auth/portal/start?inviteCode=XY89Z&force=1');
  } finally {
    await act(async () => root?.unmount());
  }
});

test('multi-tab storage sync writes deterministic session marker once and never ping-pongs /auth/session', async () => {
  const listeners = new Map();
  const storageMap = new Map();
  let setItemWrites = 0;
  let sessionRequests = 0;

  const localStorage = {
    getItem(key) { return storageMap.has(key) ? storageMap.get(key) : null; },
    setItem(key, value) {
      setItemWrites++;
      const oldValue = localStorage.getItem(key);
      storageMap.set(key, String(value));
      // Simulate sibling tab reacting to StorageEvent and calling /auth/session -> accept()
      if (oldValue !== String(value)) {
        const handler = listeners.get('storage');
        if (handler) handler({ key, oldValue, newValue: String(value) });
      }
    },
    removeItem(key) {
      storageMap.delete(key);
    },
  };

  globalThis.window = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    localStorage,
  };

  const dependencies = {
    react: React,
    'react/jsx-runtime': require('react/jsx-runtime'),
    './App': { __esModule: true, default: () => null },
    './api': {
      AUTH_EXPIRED_EVENT: 'expired',
      setAuthCsrfToken() {},
      apiRequest: async (path) => {
        if (path === '/auth/session') {
          sessionRequests++;
          return { enabled: true, user: { employeeId: 'BT-10001', name: 'Multi Tab User', isGuest: false } };
        }
        throw new Error('Unexpected path ' + path);
      },
    },
    './accountScope': { setAccountScope() {} },
    './summaryHistory': { clearSummarySession() {} },
    './useRoomCodeCooldown': cooldownModule,
    './usePreferences': { usePreferences: () => ({ preferences: {} }) },
    './BalitowerLoading': { BalitowerLoading: () => null },
    './pushNotifications': { disablePush: async () => {} },
    'lucide-react': { AlertCircle: () => null, Eye: () => null, EyeOff: () => null, Loader2: () => null, LockKeyhole: () => null, Mail: () => null },
  };

  const source = readFileSync(new URL('../src/AuthGate.tsx', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, name => dependencies[name] || {});

  let root;
  try {
    await act(async () => {
      root = create(React.createElement(exports.AuthGate));
    });
    // Initial check writes marker once; sibling reaction runs check() once and sees identical marker -> stops (no loop!)
    assert.equal(storageMap.get('balicall_active_session'), 'BT-10001:user');
    assert.equal(setItemWrites, 1, 'localStorage.setItem must not rewrite identical session marker');
    assert.ok(sessionRequests <= 2, `Expected at most 2 session checks, got ${sessionRequests}`);

    // Identical oldValue/newValue storage event must be ignored completely
    const before = sessionRequests;
    await act(async () => {
      listeners.get('storage')?.({
        key: 'balicall_active_session',
        oldValue: 'BT-10001:user',
        newValue: 'BT-10001:user',
      });
    });
    assert.equal(sessionRequests, before);
  } finally {
    await act(async () => root?.unmount());
  }
});

test('same-tab hashchange to invite link updates guest room code and clears stale guest error', async () => {
  const listeners = new Map();
  globalThis.window = {
    location: { hash: '#/home', search: '' },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  const dependencies = {
    react: React,
    'react/jsx-runtime': require('react/jsx-runtime'),
    './App': { __esModule: true, default: () => null },
    './api': {
      AUTH_EXPIRED_EVENT: 'expired',
      setAuthCsrfToken() {},
      apiRequest: async (path) => {
        if (path === '/auth/guest') throw new Error('Undangan tidak tersedia atau rapat sudah selesai.');
        return { enabled: true, user: null };
      },
    },
    './accountScope': { setAccountScope() {} },
    './summaryHistory': { clearSummarySession() {} },
    './useRoomCodeCooldown': cooldownModule,
    './usePreferences': { usePreferences: () => ({ preferences: {} }) },
    './BalitowerLoading': { BalitowerLoading: () => null },
    './pushNotifications': { disablePush: async () => {} },
    'lucide-react': { AlertCircle: () => null, Eye: () => null, EyeOff: () => null, Loader2: () => null, LockKeyhole: () => null, Mail: () => null, User: () => null },
  };
  const source = readFileSync(new URL('../src/AuthGate.tsx', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, name => dependencies[name] || {});

  let root;
  try {
    await act(async () => {
      root = create(React.createElement(exports.LoginPage, {
        checking: false,
        serviceError: null,
        unavailable: false,
        onRetry: async () => {},
        onAuthenticated: () => {},
      }));
    });
    // Switch to guest mode and trigger 404 error with ZZZZZ
    await act(async () => {
      root.root.findByProps({ className: 'login-guest-button' }).props.onClick();
    });
    const guestInputs = root.root.findAllByType('input');
    await act(async () => {
      guestInputs[0].props.onChange({ target: { value: 'Tamu' } });
      guestInputs[1].props.onChange({ target: { value: 'ZZZZZ' } });
    });
    await act(async () => {
      await root.root.findByType('form').props.onSubmit({ preventDefault() {} });
    });
    assert.equal(root.root.findAllByProps({ role: 'alert' }).length, 1);

    // Now navigate in-place via hashchange to #/lobby?intent=join&code=AB12C
    globalThis.window.location.hash = '#/lobby?intent=join&code=ab12c';
    await act(async () => {
      listeners.get('hashchange')?.();
    });
    assert.equal(root.root.findAllByProps({ role: 'alert' }).length, 0, 'Stale guest error should be cleared');
    assert.equal(root.root.findAllByType('input').some(i => i.props.value === 'AB12C'), true, 'Invite code should update to AB12C');
  } finally {
    await act(async () => root?.unmount());
  }
});
