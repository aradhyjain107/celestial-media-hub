'use client'

import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { motion, useReducedMotion } from 'framer-motion';

export function PageTransition({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const shouldReduceMotion = useReducedMotion();
  const isInitialMountRef = useRef(true);

  useEffect(() => {
    if (isInitialMountRef.current) {
      isInitialMountRef.current = false;
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      const target =
        document.getElementById('page-main-heading') ??
        document.getElementById('main-content');
      if (target instanceof HTMLElement) {
        target.focus({ preventScroll: true });
      }
    });

    return () => window.cancelAnimationFrame(frame);
  }, [pathname]);

  const offset = shouldReduceMotion ? 0 : 4;

  return (
    <motion.div
      key={pathname}
      initial={shouldReduceMotion ? false : { opacity: 0.01, y: offset }}
      animate={{ opacity: 1, y: 0 }}
      transition={
        shouldReduceMotion
          ? { duration: 0 }
          : {
              opacity: { duration: 0.14, ease: [0.22, 1, 0.36, 1] },
              y: { type: 'spring', bounce: 0, duration: 0.24 },
            }
      }
      style={{
        width: '100%',
        height: '100%',
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        willChange: 'transform, opacity',
      }}
    >
      {children}
    </motion.div>
  );
}
