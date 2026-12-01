import { SAVED_PAGE } from './OfflineChannel';

// This Web uses a separate origin with no service worker. Only its exact packaged main document,
// inline resources and an issued local-media grant (checked by the caller first) can load.
export function savedResponse(request: WebResourceRequest, saved: Resource): WebResourceResponse | null {
  const address = request.getRequestUrl();
  if (address === SAVED_PAGE && request.isMainFrame() && request.getRequestMethod() === 'GET') {
    const page = new WebResourceResponse();
    page.setResponseCode(200);
    page.setReasonMessage('OK');
    page.setResponseMimeType('text/html');
    page.setResponseEncoding('utf-8');
    page.setResponseHeader([{ headerKey: 'Cache-Control', headerValue: 'no-store' }]);
    page.setResponseData(saved);
    return page;
  }
  if (address.startsWith('data:') && !request.isMainFrame()) return null;
  const denied = new WebResourceResponse();
  denied.setResponseCode(403);
  denied.setReasonMessage('Forbidden');
  denied.setResponseData('');
  return denied;
}
