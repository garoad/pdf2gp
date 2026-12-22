function fitsGpCurve(points) {
  return points.length < 4 || (points.length === 4 && points[1].value === points[2].value);
}

function redundantPoint(start, middle, end) {
  if (start.offset === end.offset) return start.value === middle.value && middle.value === end.value;
  return (middle.value - start.value) * (end.offset - start.offset) ===
    (end.value - start.value) * (middle.offset - start.offset);
}

export function fitGpCurve(points) {
  if (!points || fitsGpCurve(points)) return { points, approximated: false };

  const compact = [];
  for (const point of points) {
    while (compact.length >= 2 && redundantPoint(compact.at(-2), compact.at(-1), point)) compact.pop();
    compact.push(point);
  }
  if (fitsGpCurve(compact)) return { points: compact, approximated: false };

  // GPIF stores one middle value with up to two positions. Keep both ends and the most pronounced turn.
  const start = compact[0];
  const end = compact.at(-1);
  const length = end.offset - start.offset;
  const pitchChange = end.value - start.value;
  const deviation = point => Math.abs((point.value - start.value) * length - pitchChange * (point.offset - start.offset));
  const middle = compact.slice(1, -1).reduce((turn, point) => deviation(point) > deviation(turn) ? point : turn);
  return { points: [start, middle, end], approximated: true };
}
