declare module 'segmentit' {
  interface SegWord {
    w: string;
    p: number;
  }

  class Segment {
    doSegment(text: string, opts?: { simple?: boolean }): SegWord[];
  }

  function useDefault(s: Segment): void;
}
