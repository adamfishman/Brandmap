import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import { AreaChart, BarList, bucketLabel, ColumnChart, formatCount, Legend, Meter } from '~/components/charts';

const dates = ['2026-10-01', '2026-10-02', '2026-10-03'];

describe('chart helpers', () => {
  it('formats counts and bucket labels', () => {
    expect(formatCount(12345.4)).toBe('12,345');
    expect(bucketLabel('2026-11-02', 'day')).toBe('Nov 2');
    expect(bucketLabel('2026-11-02', 'day', true)).toBe('Mon, Nov 2, 2026');
    expect(bucketLabel('2026-11-02', 'week', true)).toBe('Week of Nov 2, 2026');
    expect(bucketLabel('2026-11-01', 'month')).toBe('Nov 2026');
  });
});

describe('AreaChart', () => {
  it('draws a line and area per series, with the latest total labelled', () => {
    const html = renderToString(
      <AreaChart dates={dates} granularity="day" label="Stores" series={[{ key: 's', label: 'Stores', color: 'red', values: [1, 4, 12_345] }]} />,
    );
    expect(html).toContain('aria-label="Stores"');
    expect(html.match(/class="viz-line"/g)).toHaveLength(1);
    expect(html).toContain('12,345');
    expect(html).toContain('K</text>'); // the y-axis goes compact past 10,000
  });

  it('stacks series so the end label is the total', () => {
    const html = renderToString(
      <AreaChart dates={dates} granularity="day" stacked label="Brands" series={[
        { key: 'a', label: 'A', color: 'red', values: [1, 2, 3] },
        { key: 'b', label: 'B', color: 'blue', values: [1, 2, 4] },
      ]} />,
    );
    expect(html.match(/class="viz-line"/g)).toHaveLength(2);
    expect(html).toMatch(/class="viz-end-label"[^>]*>7</);
  });

  it('copes with a single bucket', () => {
    const html = renderToString(
      <AreaChart dates={['2026-11-03']} granularity="day" label="One" series={[{ key: 's', label: 'S', color: 'red', values: [0] }]} />,
    );
    expect(html).not.toContain('NaN');
  });
});

describe('ColumnChart', () => {
  it('draws one mark per non-zero segment, rounding only the top one', () => {
    const html = renderToString(
      <ColumnChart labels={['a', 'b', 'c']} label="Runs" series={[
        { key: 'ok', label: 'OK', color: 'green', values: [3, 0, 2] },
        { key: 'bad', label: 'Bad', color: 'red', values: [1, 0, 0] },
      ]} />,
    );
    expect(html).not.toContain('NaN');
    // Column a: a square base and a rounded top; column c: one rounded column; b: nothing
    expect(html.match(/<path d="M/g)).toHaveLength(2);
    expect(html.match(/<rect x="[\d.]+" y="[\d.]+" width="[\d.]+" height="[\d.]+" style="fill:green"/g)).toHaveLength(1);
  });
});

describe('BarList, Meter and Legend', () => {
  it('scales bars to the largest value and links names', () => {
    const html = renderToString(
      <BarList unit="stores" items={[{ id: 1, name: 'Alpha', n: 10, href: '/x' }, { id: 2, name: 'Beta', n: 5 }]} />,
    );
    expect(html).toContain('width:100%');
    expect(html).toContain('width:50%');
    expect(html).toContain('href="/x"');
    expect(renderToString(<BarList unit="stores" items={[]} />)).toContain('Nothing yet.');
  });

  it('shows a percentage, or a dash with nothing to measure', () => {
    expect(renderToString(<Meter label="Mapped" value={3} total={4} note="physical stores" />))
      .toMatch(/75%[\s\S]*3<!-- --> of <!-- -->4<!-- --> physical stores/);
    expect(renderToString(<Meter label="Mapped" value={0} total={0} />)).toContain('—');
  });

  it('lists every series', () => {
    const html = renderToString(<Legend series={[{ key: 'a', label: 'A', color: 'red' }, { key: 'b', label: 'B', color: 'blue' }]} />);
    expect(html.match(/<li>/g)).toHaveLength(2);
  });
});
