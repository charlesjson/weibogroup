declare module 'segmentit' {
  interface SegWord {
    w: string;
    p: number;
  }

  class Segment {
    doSegment(text: string): SegWord[];
    doSegment(text: string, opts: { simple: true }): string[];
    doSegment(text: string, opts: { simple?: boolean }): SegWord[] | string[];
  }

  function useDefault(s: Segment): void;
}
