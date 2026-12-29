'use strict';

const ALLOWED_NATIVE_EDIT_ACTIONS = Object.freeze(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']);

function buildMacApplicationMenuTemplate({
  appName = 'SUB Tool',
  isDev = false,
  onRequestQuit = () => {},
  onEditAction = () => {},
  onZoomAction = () => {},
} = {}) {
  const editItem = (label, accelerator, action) => ({
    label,
    accelerator,
    click: (_item, focusedWindow) => onEditAction(action, focusedWindow),
  });
  const zoomItem = (label, accelerator, action) => ({
    label,
    accelerator,
    registerAccelerator: false,
    click: (_item, focusedWindow) => onZoomAction(action, focusedWindow),
  });

  const appSubmenu = [
    { role: 'about', label: `關於 ${appName}` },
    { type: 'separator' },
    { role: 'services', label: '服務' },
    { type: 'separator' },
    // 不綁定 Cmd+H，保留給工作區安全框快捷鍵（toggle_safe_frame）
    { role: 'hideOthers', label: '隱藏其他視窗' },
    { role: 'unhide', label: '顯示全部' },
    { type: 'separator' },
    // 經由主視窗／佇列關閉防線退出，避免 Cmd+Q 直接繞過未存檔專案與轉檔確認
    { label: `結束 ${appName}`, accelerator: 'Command+Q', click: () => onRequestQuit() },
  ];

  const editSubmenu = [
    editItem('復原', 'Command+Z', 'undo'),
    editItem('重做', 'Shift+Command+Z', 'redo'),
    { type: 'separator' },
    { role: 'cut', label: '剪下' },
    editItem('拷貝', 'Command+C', 'copy'),
    editItem('貼上', 'Command+V', 'paste'),
    editItem('全選', 'Command+A', 'selectAll'),
  ];

  const viewSubmenu = [
    zoomItem('放大介面', 'Command+=', 'in'),
    zoomItem('縮小介面', 'Command+-', 'out'),
    zoomItem('重設介面縮放', 'Command+0', 'reset'),
  ];

  const windowSubmenu = [
    { role: 'minimize', label: '最小化' },
    { role: 'zoom', label: '縮放' },
    { type: 'separator' },
    { role: 'front', label: '將全部視窗移至最前' },
  ];

  const template = [
    { label: appName, submenu: appSubmenu },
    { label: '編輯', submenu: editSubmenu },
    { label: '檢視', submenu: viewSubmenu },
    { label: '視窗', role: 'windowMenu', submenu: windowSubmenu },
  ];

  if (isDev) {
    template.splice(3, 0, {
      label: '開發',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
      ],
    });
  }

  return template;
}

function installMacApplicationMenu({ Menu, platform = process.platform, ...options } = {}) {
  if (platform !== 'darwin' || !Menu || typeof Menu.buildFromTemplate !== 'function' || typeof Menu.setApplicationMenu !== 'function') {
    return null;
  }
  const template = buildMacApplicationMenuTemplate(options);
  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
  return menu;
}

module.exports = {
  ALLOWED_NATIVE_EDIT_ACTIONS,
  buildMacApplicationMenuTemplate,
  installMacApplicationMenu,
};
