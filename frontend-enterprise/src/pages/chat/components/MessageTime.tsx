import { useLayoutEffect, useRef, useState } from 'react';
import styles from './MessageTime.module.css';

export default function MessageTime({ value, label }: { value: string; label: string }) {
  const ref = useRef<HTMLTimeElement>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const time = ref.current;
    const bubble = time?.parentElement;
    const row = bubble?.closest('.cw-message-row');
    if (!time || !bubble || !row) return;
    const measure = () => {
      const leftLimit = Math.max(0, row.getBoundingClientRect().left);
      setCompact(bubble.getBoundingClientRect().left - time.offsetWidth - 10 < leftLimit);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    observer.observe(bubble);
    return () => observer.disconnect();
  }, []);
  return <time ref={ref} className={styles.time} data-compact={compact || undefined}
    dateTime={value} aria-hidden="true" data-i18n-ignore>{label}</time>;
}
