import { useCallback, useEffect, useMemo, useRef } from 'react';

const DIRECTORY_API_UNSUPPORTED_MESSAGE = '当前浏览器不支持目录访问 API，请使用最新版 Chrome/Edge';

interface UseDirectoryAccessSupportOptions {
  resetKey: string;
  onUnsupported: (message: string) => void;
}

export function useDirectoryAccessSupport({
  resetKey,
  onUnsupported,
}: UseDirectoryAccessSupportOptions) {
  const notificationShownRef = useRef(false);
  const supported = useMemo(() => (
    typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function'
  ), []);

  useEffect(() => {
    notificationShownRef.current = false;
  }, [resetKey]);

  const notifyUnsupported = useCallback(() => {
    if (notificationShownRef.current) return;
    notificationShownRef.current = true;
    onUnsupported(DIRECTORY_API_UNSUPPORTED_MESSAGE);
  }, [onUnsupported]);

  return {
    supportsDirectoryAccessApi: supported,
    notifyDirectoryApiUnsupported: notifyUnsupported,
  };
}
