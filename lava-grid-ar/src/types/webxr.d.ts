declare global {
  interface XRAnchor {
    anchorSpace: XRSpace;
    delete?: () => void;
  }

  interface XRHitTestResult {
    getPose(baseSpace: XRSpace): XRPose | undefined;
    createAnchor?: () => Promise<XRAnchor>;
  }

  interface XRHitTestSource {
    cancel(): void;
  }

  interface XRSession {
    requestHitTestSource?(options: { space: XRSpace }): Promise<XRHitTestSource>;
  }

  interface XRFrame {
    getHitTestResults(hitTestSource: XRHitTestSource): XRHitTestResult[];
  }
}

export {};
