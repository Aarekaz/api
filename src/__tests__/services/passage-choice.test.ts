import { expect, it } from "vitest";
import { choosePassage } from "../../services/passage-choice";

function mark(id: string, excerpt: string, url?: string) {
  return { highlight_id: id, document_id: id, excerpt, url, annotated: 0, draft: null };
}
it("does not mistake a publisher footer or the same article saved twice for independent evidence", () => {
  const footer = "Please click below to continue reading the story about ";
  expect(choosePassage([mark("a","Sourdough. "+footer+"bread."), mark("b","Orbit. "+footer+"NASA.")])?.reason).toBe("passage");
  const a = mark("a","Optical kerning can improve typography.","https://example.org/article");
  const b = mark("b","Typography gets easier with optical kerning.","https://example.org/article#paragraph");
  expect(choosePassage([a,b])?.reason).toBe("passage");
  expect(choosePassage([a,{...b, url: "https://example.org/second"}])?.reason).toBe("compare");
});
