'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Lista explícita de canais IPC autorizados (allowlist estrita)
const ALLOWED_INVOKE_CHANNELS = new Set([
  'carregar-dados',
  'salvar-dados',
  'app-info'
]);

function safeInvoke(channel, ...args) {
  if (!ALLOWED_INVOKE_CHANNELS.has(channel)) {
    return Promise.reject(new Error(`Canal IPC não autorizado: ${channel}`));
  }
  return ipcRenderer.invoke(channel, ...args);
}

contextBridge.exposeInMainWorld(
  'serraElectronAPI',
  Object.freeze({
    isElectron: true,
    carregarDados: () => safeInvoke('carregar-dados'),
    salvarDados: (dados) => {
      if (!dados || typeof dados !== 'object' || Array.isArray(dados)) {
        return Promise.reject(new Error('Payload inválido para salvar-dados.'));
      }
      return safeInvoke('salvar-dados', dados);
    },
    getAppInfo: () => safeInvoke('app-info')
  })
);
