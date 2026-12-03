const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('TENDO_API_URL', process.env.TENDO_API_URL);
