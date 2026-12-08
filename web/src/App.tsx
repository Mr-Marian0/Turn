import { useEffect } from 'react';
import { getState, patchUi, useStore } from './store';
import { boot, fitAll, hideNodes, removeEdge, select } from './actions';
import { Canvas } from './canvas/Canvas';
import { ContextMenu, Dock, Minimap, Shelf, ToastView, TopBar } from './ui/Chrome';
import { Library } from './ui/Library';
import { Palette } from './ui/Palette';
import { Transcript } from './ui/Transcript';
import { PreviewHost } from './ui/Attachments';

export function App() {
  const loaded = useStore((s) => s.loaded);
  const loadError = useStore((s) => s.loadError);

  useEffect(() => {
    void boot();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const typing = t.closest('input, textarea, select, [contenteditable]');
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        patchUi({ palette: !getState().ui.palette });
        return;
      }
      if (typing) return;
      const { selection, ui } = getState();
      if (e.key === 'Escape') {
        if (ui.menu) patchUi({ menu: null });
        else if (ui.palette) patchUi({ palette: false });
        else if (ui.transcript) patchUi({ transcript: null });
        else select([]);
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selection.edge) removeEdge(selection.edge);
        else if (selection.nodes.length) hideNodes(selection.nodes);
      } else if (e.key.toLowerCase() === 'f' && !e.ctrlKey && !e.metaKey) {
        fitAll();
      } else if (e.key.toLowerCase() === 'l' && !e.ctrlKey && !e.metaKey) {
        patchUi({ library: !ui.library });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (loadError)
    return (
      <div className="boot-screen">
        <h1>Can't reach the local canvas service</h1>
        <p>{loadError}</p>
        <p>
          Start it with <code>npm start</code> in the project folder, then reload this page.
        </p>
      </div>
    );
  if (!loaded)
    return (
      <div className="boot-screen">
        <p className="eyebrow">Reading ~/.claude/projects…</p>
      </div>
    );

  return (
    <div className="app">
      <Canvas />
      <TopBar />
      <Dock />
      <Minimap />
      <Library />
      <Transcript />
      <Shelf />
      <Palette />
      <ContextMenu />
      <ToastView />
      <PreviewHost />
    </div>
  );
}
