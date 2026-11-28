import { describe, expect, it } from "vitest";
import { PARAPHRASE_MAX_WORDS, requesterNameWords, scrubParaphrase } from "@/server/extraction/scrub";

const scrub = (text: string | null | undefined, requesterFirstName: string | null = "Alex") => scrubParaphrase(text, { requesterFirstName });

describe("scrubParaphrase: the requester's name", () => {
  it("replaces the name with they, and its possessive with their", () => {
    expect(scrub("Alex talked about work all night")).toBe("They talked about work all night");
    expect(scrub("Alex's stories ran long")).toBe("Their stories ran long");
    expect(scrub("Liked alex’s humor")).toBe("Liked their humor");
    expect(scrub("ALEX arrived late")).toBe("They arrived late");
  });

  it("keeps the verb in agreement and uses them after a preposition", () => {
    expect(scrub("Alex was late and Alex is quiet")).toBe("They were late and they are quiet");
    expect(scrub("Alex doesn't ask questions")).toBe("They don't ask questions");
    expect(scrub("Laughed a lot with Alex")).toBe("Laughed a lot with them");
  });

  it("matches whole words only, including names of several parts", () => {
    expect(scrub("Wore alexandrite earrings", "Alex")).toBe("Wore alexandrite earrings");
    expect(scrub("Mary Ann was warm; Mary laughed", "Mary Ann")).toBe("They were warm; they laughed");
    expect(scrub("Jean-Luc planned it", "Jean-Luc")).toBe("They planned it");
    expect(scrub("Talked about D'Angelo's job", "D'Angelo")).toBe("Talked about their job");
  });

  it("finds a name hidden by invisible characters, or written without its accents", () => {
    expect(scrub("Al​ex kept talking")).toBe("They kept talking");
    expect(scrub("Zoë was warm and zoe laughed", "Zoë")).toBe("They were warm and they laughed");
  });

  it("never matches a one-letter name", () => {
    expect(scrub("Had a great time, a really nice evening", "A")).toBe("Had a great time, a really nice evening");
  });

  it("replaces a name that is also a word only where it is written as a name", () => {
    expect(scrub("Will said they will call", "Will")).toBe("They said they will call");
    expect(scrub("Planned to see if it may work", "May")).toBe("Planned to see if it may work");
  });

  it("leaves the text alone without a name", () => {
    expect(scrub("Alex was late", null)).toBe("Alex was late");
  });
});

describe("scrubParaphrase: quotes", () => {
  it("removes quoted passages, straight and curly", () => {
    expect(scrub('Kept saying "you look tired" all night')).toBe("Kept saying all night");
    expect(scrub("Said “let’s do this again” at the end")).toBe("Said at the end");
    expect(scrub("Called it 'a total waste' twice")).toBe("Called it twice");
    expect(scrub("Called it ‘a total waste’ twice")).toBe("Called it twice");
    expect(scrub("Their «big plan» was vague")).toBe("Their was vague");
  });

  it("keeps apostrophes inside words and removes stray quote marks", () => {
    expect(scrub("Didn't ask questions; the friends' plans clashed")).toBe("Didn't ask questions; the friends plans clashed");
    expect(scrub("Loved '90s music")).toBe("Loved 90s music");
    expect(scrub("Wasn’t on time")).toBe("Wasn't on time");
  });

  it("drops a paraphrase with an unpaired double quote, since the quote's extent is unknown", () => {
    expect(scrub('Kept saying "you look tired')).toBeNull();
  });

  it("stores nothing when the paraphrase was only a quote", () => {
    expect(scrub('"you talk about work too much"')).toBeNull();
  });
});

describe("scrubParaphrase: other names, places and dates", () => {
  it("drops a paraphrase with a capitalized word mid-sentence", () => {
    expect(scrub("Took them to Joe's Diner on 5th Ave")).toBeNull();
    expect(scrub("Mentioned an ex called Jordan")).toBeNull();
    expect(scrub("Was late on Friday")).toBeNull();
    expect(scrub("Kept talking about NYC")).toBeNull();
  });

  it("keeps capitals that start a sentence, and I, OK, TV and AI", () => {
    expect(scrub("Was quiet at first. Opened up later")).toBe("Was quiet at first. Opened up later");
    expect(scrub("Said I was hard to read")).toBe("Said I was hard to read");
    expect(scrub("Seemed OK with a quiet night of TV")).toBe("Seemed OK with a quiet night of TV");
  });
});

describe("scrubParaphrase: contact details", () => {
  it("strips email addresses, URLs and @handles", () => {
    expect(scrub("Shared sam.smith+dates@example.co.uk right away")).toBe("Shared right away");
    expect(scrub("Kept showing https://example.com/photos?id=3 on the phone")).toBe("Kept showing on the phone");
    expect(scrub("Sent www.example.org/menu before")).toBe("Sent before");
    expect(scrub("Mentioned instagram.com/somebody twice")).toBe("Mentioned twice");
    expect(scrub("Asked to follow @sam_s.dates later")).toBe("Asked to follow later");
  });

  it("strips phone numbers in common formats, but not short numbers", () => {
    expect(scrub("Gave out 555-123-4567 early")).toBe("Gave out early");
    expect(scrub("Gave out (555) 123 4567 early")).toBe("Gave out early");
    expect(scrub("Gave out +1 555.123.4567 early")).toBe("Gave out early");
    expect(scrub("Arrived 20 minutes late at 7:30")).toBe("Arrived 20 minutes late at 7:30");
  });
});

describe("scrubParaphrase: length and emptiness", () => {
  it("caps the paraphrase at 20 words", () => {
    const long = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
    const out = scrub(long)!;
    expect(out.split(" ")).toHaveLength(PARAPHRASE_MAX_WORDS);
    expect(out.startsWith("word0 word1")).toBe(true);
    expect(scrub(`${"one, ".repeat(19)}twenty, twentyone`)).toBe(`${"one, ".repeat(19)}twenty`);
  });

  it("returns null for nothing, blanks and leftover punctuation", () => {
    expect(scrub(null)).toBeNull();
    expect(scrub(undefined)).toBeNull();
    expect(scrub("")).toBeNull();
    expect(scrub("   ")).toBeNull();
    expect(scrub(" , ; - ")).toBeNull();
    expect(scrub("alex@example.com")).toBeNull();
  });

  it("tidies the gaps a removal leaves", () => {
    expect(scrub('Talked about work ("too much") , then left')).toBe("Talked about work, then left");
  });
});

describe("requesterNameWords", () => {
  it("gives the name's lower-case words without accents, with possessive forms", () => {
    expect([...requesterNameWords("Zoë Ann")].sort()).toEqual(["ann", "anns", "zoe", "zoes"]);
    expect(requesterNameWords(null).size).toBe(0);
    expect(requesterNameWords("Will").size).toBe(0);
  });
});
