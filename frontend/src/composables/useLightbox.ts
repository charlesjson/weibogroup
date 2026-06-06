import { ref } from 'vue';

const lightboxUrl = ref<string | null>(null);

export function useLightbox() {
  function openLightbox(url: string): void {
    lightboxUrl.value = url;
  }

  function closeLightbox(): void {
    lightboxUrl.value = null;
  }

  return { lightboxUrl, openLightbox, closeLightbox };
}
