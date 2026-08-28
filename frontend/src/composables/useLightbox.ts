import { ref, type Ref } from 'vue';

const lightboxUrl: Ref<string | null> = ref<string | null>(null);

export interface LightboxComposable {
  lightboxUrl: Ref<string | null>;
  openLightbox: (url: string) => void;
  closeLightbox: () => void;
}

export function useLightbox(): LightboxComposable {
  function openLightbox(url: string): void {
    lightboxUrl.value = url;
  }

  function closeLightbox(): void {
    lightboxUrl.value = null;
  }

  return { lightboxUrl, openLightbox, closeLightbox };
}
