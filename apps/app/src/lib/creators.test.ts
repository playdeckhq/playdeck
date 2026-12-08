import assert from "node:assert/strict";
import { test } from "node:test";

import { compact, median, percent, SAMPLE_CREATORS, scoreCreator, type Creator } from "./creators";

const base: Creator = {
  id: "x",
  name: "Test",
  handle: "@test",
  platform: "tiktok",
  followers: 10_000,
  topic: "t",
  posts: [],
  postsPerWeek: 3,
  suspectViews: false,
  commentNote: "",
  avatar: 1,
};

test("median of an even and an odd list", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), 0);
});

test("a creator with no posts scores only what needs no views", () => {
  const score = scoreCreator(base);
  assert.equal(score.medianViews, 0);
  assert.equal(score.engagementRate, 0);
  // Steady posting (15) and real views (10) are the only parts that do not read the posts.
  assert.equal(score.total, 25);
});

test("strong numbers on every part give full marks", () => {
  const posts = [
    { views: 10_000, likes: 1_200, comments: 0, shares: 0 },
    { views: 10_000, likes: 1_200, comments: 0, shares: 0 },
    { views: 10_000, likes: 1_200, comments: 0, shares: 0 },
    { views: 40_000, likes: 4_800, comments: 0, shares: 0 },
  ];
  const score = scoreCreator({ ...base, posts });
  assert.equal(score.total, 100);
  assert.equal(score.outlierShare, 0.25);
});

test("a fake-view flag takes away the real-views part only", () => {
  const posts = [{ views: 5_000, likes: 500, comments: 0, shares: 0 }];
  const clean = scoreCreator({ ...base, posts });
  const flagged = scoreCreator({ ...base, posts, suspectViews: true });
  assert.equal(clean.total - flagged.total, 10);
});

test("the parts always add up to the total and stay within their share", () => {
  for (const creator of SAMPLE_CREATORS) {
    const score = scoreCreator(creator);
    assert.equal(score.parts.reduce((sum, part) => sum + part.points, 0), score.total);
    for (const part of score.parts) assert.ok(part.points >= 0 && part.points <= part.of, `${creator.id} ${part.label}`);
    assert.ok(score.total >= 0 && score.total <= 100);
  }
});

test("the sample ranks a real, engaged small creator above a big quiet one", () => {
  const byId = Object.fromEntries(SAMPLE_CREATORS.map((creator) => [creator.id, scoreCreator(creator).total]));
  assert.ok(byId.c1 > byId.c8);
  assert.ok(byId.c5 > byId.c3);
});

test("numbers read the way the cards print them", () => {
  assert.equal(compact(950), "950");
  assert.equal(compact(48_200), "48.2k");
  assert.equal(compact(2_400_000), "2.4M");
  assert.equal(percent(0.0812), "8.1%");
  assert.equal(percent(0.5), "50%");
});
