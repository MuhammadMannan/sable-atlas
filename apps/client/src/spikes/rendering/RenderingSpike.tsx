import { Badge, Button, Notice, Panel } from '@sable/ui';
import { getRouteApi } from '@tanstack/react-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { platform, saveSpikeReport } from '../../platform';
import { PageTitle } from '../../shell/PageTitle';
import {
  measureFrameRate,
  runDrawingChecks,
  type DrawingReport,
  type FrameSample,
} from './run';

type State = {
  running: boolean;
  drawing?: DrawingReport;
  frameRate?: FrameSample[];
  error?: string;
};

const route = getRouteApi('/spikes/rendering');

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export function RenderingSpike() {
  const { autorun } = route.useSearch();
  const host = useRef<HTMLDivElement>(null);
  const started = useRef(false);
  const [state, setState] = useState<State>({ running: false });

  // CI path: drawing checks only, reported to the desktop shell when there is one.
  const runForCi = useCallback(async (canvasHost: HTMLElement) => {
    setState({ running: true });
    try {
      const drawing = await runDrawingChecks(canvasHost);
      setState({ running: false, drawing });
      await saveSpikeReport({ platform: await platform.info(), ...drawing });
    } catch (error) {
      setState({ running: false, error: messageOf(error) });
      await saveSpikeReport({ error: messageOf(error) });
    }
  }, []);

  const runAll = async (canvasHost: HTMLElement) => {
    setState({ running: true });
    let drawing: DrawingReport | undefined;
    try {
      drawing = await runDrawingChecks(canvasHost);
      setState({ running: true, drawing });
      const frameRate = await measureFrameRate(canvasHost);
      setState({ running: false, drawing, frameRate });
    } catch (error) {
      // A frame rate failure must not hide drawing results that are already known.
      setState({ running: false, ...(drawing && { drawing }), error: messageOf(error) });
    }
  };

  useEffect(() => {
    const canvasHost = host.current;
    if (autorun && canvasHost && !started.current) {
      started.current = true;
      queueMicrotask(() => void runForCi(canvasHost));
    }
  }, [autorun, runForCi]);

  return (
    <div className="grid max-w-5xl gap-5">
      <PageTitle>Rendering check</PageTitle>
      <p className="max-w-prose font-reading text-reading">
        Checks that the map engine draws correctly, then measures its frame rate. Keep
        this window visible. Takes about ten seconds.
      </p>
      <Button
        variant="primary"
        busy={state.running}
        busyLabel="Checking…"
        onClick={() => {
          if (host.current) void runAll(host.current);
        }}
      >
        Run check
      </Button>
      <p role="status" className="sr-only">
        {state.running ? 'Checking' : state.drawing ? 'Check finished' : ''}
      </p>
      <div ref={host} className="border-2 border-rule empty:hidden" />
      {state.error && <Notice tone="error">The check failed: {state.error}</Notice>}
      {state.drawing && <Report report={state.drawing} />}
      {state.frameRate && (
        <Panel title="Frame rate">
          <ul className="grid gap-1 font-mono text-label">
            {state.frameRate.map(({ scene, fps, p95FrameMs }) => (
              <li key={scene}>
                {scene}: {fps} fps, 95% of frames within {p95FrameMs} ms
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}

function Report({ report }: { report: DrawingReport }) {
  return (
    <Panel title="Drawing">
      <p className="mb-4 font-mono text-label break-words">
        WebGL {report.webglVersion}, {report.gpu}
      </p>
      <ul className="grid gap-2">
        {report.checks.map(({ name, passed, detail }) => (
          <li key={name} className="flex flex-wrap items-center gap-3">
            <Badge tone={passed ? 'shared' : 'danger'}>{passed ? 'Pass' : 'Fail'}</Badge>
            {name}
            <span className="font-mono text-label text-quiet">{detail}</span>
          </li>
        ))}
      </ul>
      <script type="application/json" data-testid="spike-report">
        {JSON.stringify(report)}
      </script>
    </Panel>
  );
}
