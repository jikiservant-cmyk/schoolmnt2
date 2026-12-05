'use client';

import dynamic from 'next/dynamic';

const PwaInstallPrompt = dynamic(() => import('@/components/PwaInstallPrompt'), {
  ssr: false,
});

const PwaRegistry = dynamic(() => import('@/components/PwaRegistry'), {
  ssr: false,
});

export default function PwaClientComponents() {
  return (
    <>
      <PwaRegistry />
      <PwaInstallPrompt />
    </>
  );
}
