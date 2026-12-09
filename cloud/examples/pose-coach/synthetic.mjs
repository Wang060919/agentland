// Keypoints of a person doing squats, made up: a side view whose knees bend from 175° to 90° and back once per rep.
// Real clips are what the model is for; this gives tests and demos a clip with a known number of reps and no
// camera. Frames are COCO-17 [x, y] pixel points, the layout the pose package takes as `keypoints`.
export function squatKeypoints(reps = 5, framesPerRep = 30) {
  const leg = (dx, angle) => {
    const ankle = [200 + dx, 400], shank = 100, thigh = 100;
    const bend = ((180 - angle) * Math.PI) / 180;
    const knee = [ankle[0] + shank * Math.sin(bend / 2), ankle[1] - shank * Math.cos(bend / 2)];
    const hip = [knee[0] - thigh * Math.sin(bend / 2), knee[1] - thigh * Math.cos(bend / 2)];
    return { ankle, knee, hip };
  };
  const frames = [];
  for (let r = 0; r < reps; r++) {
    for (let i = 0; i < framesPerRep; i++) {
      const angle = 175 - (85 * (1 - Math.cos((2 * Math.PI * i) / framesPerRep))) / 2;
      const L = leg(-12, angle), R = leg(12, angle);
      const y = (L.hip[1] + R.hip[1]) / 2;
      const k = [
        [200, y - 200], [195, y - 205], [205, y - 205], [190, y - 200], [210, y - 200], // nose, eyes, ears
        [188, y - 160], [212, y - 160], [180, y - 110], [220, y - 110], [182, y - 60], [218, y - 60], // shoulders, elbows, wrists
        L.hip, R.hip, L.knee, R.knee, L.ankle, R.ankle,
      ];
      frames.push(k.map(([px, py]) => [Math.round(px * 10) / 10, Math.round(py * 10) / 10]));
    }
  }
  return frames;
}

/** Standing still: no rep to count. */
export const standingKeypoints = (frames = 60) => squatKeypoints(1, 2).slice(0, 1).flatMap(f => Array.from({ length: frames }, () => f));
