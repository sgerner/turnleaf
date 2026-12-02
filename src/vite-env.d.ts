/// <reference types="vite/client" />

declare const __APP_VERSION__: string;

declare module 'epubjs/src/epubcfi' {
  import EpubCFI from 'epubjs/types/epubcfi';
  export default EpubCFI;
}
