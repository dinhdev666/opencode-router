/**
 * Saves a `Blob` to the operator's disk through a temporary object URL.
 *
 * Shared by the Logs export (`api.logs.exportFile`, which preserves the server's
 * `content-type`) and the Settings snapshot export (a `application/json` blob built from
 * text). The anchor attributes and the revoke delay are load-bearing: `rel="noopener"`
 * keeps the download from inheriting the dashboard's window, and the 4 s timeout lets
 * Safari start the download before the URL stops resolving.
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  // Revoke on the next macrotask so Safari has started the download.
  window.setTimeout(() => URL.revokeObjectURL(url), 4_000);
}
