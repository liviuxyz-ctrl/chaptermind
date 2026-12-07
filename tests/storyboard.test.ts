import { describe, expect, it } from 'vitest';
import {
  extractStoryboardSpecFromPlayerResponse,
  getStoryboardFrameAt,
  isAllowedStoryboardSpec,
  parseStoryboardSpec,
} from '../src/shared/storyboard';

describe('YouTube storyboard frame preview', () => {
  const sampleSpec =
    'https://i.ytimg.com/sb/8wG1v5rfPwA/storyboard3_L$L/$N.jpg?sqp=abc' +
    '|48#27#100#10#10#0#default#rs$AAA' +
    '|80#45#258#10#10#5000#M$M#rs$BBB' +
    '|160#90#258#5#5#5000#M$M#rs$CCC' +
    '|320#180#258#3#3#5000#M$M#rs$DDD';

  it('validates allowed ytimg storyboard hosts only', () => {
    expect(isAllowedStoryboardSpec(sampleSpec)).toBe(true);
    expect(isAllowedStoryboardSpec('https://evil.example/sb/x/L$L/$N.jpg|80#45#10#5#5#1000#M$M#sig')).toBe(false);
    expect(isAllowedStoryboardSpec('')).toBe(false);
  });

  it('extracts spec from playerResponse.storyboards.playerStoryboardSpecRenderer', () => {
    expect(
      extractStoryboardSpecFromPlayerResponse({
        storyboards: { playerStoryboardSpecRenderer: { spec: sampleSpec } },
      })
    ).toBe(sampleSpec);
    expect(extractStoryboardSpecFromPlayerResponse({})).toBeUndefined();
  });

  it('picks the sharpest level (320x180) and computes exact sheet + tile coordinates', () => {
    const track = parseStoryboardSpec(sampleSpec, 1293);
    expect(track).not.toBeNull();
    expect(track!.level.width).toBe(320);
    expect(track!.level.height).toBe(180);
    expect(track!.level.levelIndex).toBe(3);

    // At 55s with 5000ms interval -> frameIndex = 11. 3x3 = 9 per sheet -> sheet 1, inSheet = 2 (row 0, col 2)
    const frame = getStoryboardFrameAt(track!, 55);
    expect(frame.url).toBe('https://i.ytimg.com/sb/8wG1v5rfPwA/storyboard3_L3/M1.jpg?sqp=abc&sigh=rs%24DDD');
    expect(frame.row).toBe(0);
    expect(frame.col).toBe(2);
    expect(frame.cols).toBe(3);
    expect(frame.rows).toBe(3);
  });
});
