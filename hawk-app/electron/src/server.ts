/** Electron server orchestration boundary. Domain work lives in daemon-lifecycle and library-session. */
export { setAiProvider, getServerFailure, getStartedConn, stopServer, stopServerAndWait } from './daemon-lifecycle';
export { pickLibrary, openLibraryAt, restartCurrent, retryServerPort } from './library-session';
