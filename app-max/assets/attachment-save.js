(function(root) {
  'use strict';
  function remoteUrl(value) {
    if (!value) return '';
    const url = new URL(value, document.baseURI);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.origin === location.origin)) {
      throw Error('Недопустимая ссылка на вложение');
    }
    return url.href;
  }

  function asBlob(base64, mimeType) {
    const binary = atob(String(base64).replace(/^data:[^,]*,/, ''));
    return new Blob([Uint8Array.from(binary, char => char.charCodeAt(0))], {type:mimeType});
  }

  function asBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(Error('Не удалось прочитать файл'));
      reader.readAsDataURL(blob);
    });
  }

  async function save({fileName, mimeType, blob, base64, url, ticket}, current = () => true) {
    if (!current()) return;
    fileName = String(fileName || 'Вложение').replace(/[\\/\u0000-\u001f]/g, '_');
    mimeType ||= blob?.type || 'application/octet-stream';
    base64 = String(base64 || '').replace(/^data:[^,]*,/, '');
    url = remoteUrl(url);
    const native = root.Capacitor?.getPlatform?.() === 'android';
    const plugin = native && root.Capacitor.Plugins?.AttachmentSave;
    if (native && !plugin?.save) throw Error('Для сохранения вложений обновите приложение');

    // Stream authenticated same-origin tickets straight to the destination.
    // Direct links may redirect; read those bytes before triggering the download.
    if (url && !blob && !base64 && (!ticket || (!native && new URL(url).origin !== location.origin))) {
      const response = await fetch(url, {credentials:'same-origin'});
      if (!response.ok) throw Error('Не удалось получить вложение (HTTP ' + response.status + ')');
      blob = await response.blob();
      if (!current()) return;
    }
    if (native) {
      const source = ticket && url ? {url:root.ITUS_SERVER_ROUTE?.resolve(url) || url}
        : {base64:base64 || (blob && await asBase64(blob))};
      if (!source.url && !source.base64) throw Error('1С не передала содержимое файла');
      if (!current()) return;
      try { await plugin.save({...source, fileName, mimeType}); }
      catch (error) { if (error.code !== 'SAVE_CANCELLED') throw error; }
      return;
    }

    if (!blob && base64) blob = asBlob(base64, mimeType);
    const owned = blob ? URL.createObjectURL(blob) : '';
    if (!owned && !url) throw Error('1С не передала содержимое файла');
    const link = document.createElement('a');
    link.href = owned || url;
    link.download = fileName;
    link.hidden = true;
    document.body.append(link);
    try { link.click(); }
    finally {
      link.remove();
      if (owned) setTimeout(() => URL.revokeObjectURL(owned), 60000);
    }
  }
  // The byte bridge reports this exact 502 when 1C returns only a download URL.
  // Use only the URL already present on the selected, authenticated attachment.
  function selectedLinkOnMismatch(error, file) {
    if (error?.status !== 502 || error.code !== 'MEDIA_FILE_MISMATCH' || !file?.fileRef) return '';
    return remoteUrl(file.downloadUrl);
  }
  root.ITUS_ATTACHMENT_SAVE = {save, asBlob, selectedLinkOnMismatch};
})(window);
