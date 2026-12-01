// The .env reader: a note after a value never becomes part of it (a key with an inline comment had made
// every Alchemy mainnet URL fail with 401).
import { describe, it, expect } from "vitest";
import { parseEnv } from "../src/config.js";

describe(".env values", () => {
  it("an inline comment after an unquoted value is not part of the value", () => {
    expect(parseEnv("ALCHEMY_MAINNET_KEY=https://eth-mainnet.g.alchemy.com/v2/abc    # the free app\n").ALCHEMY_MAINNET_KEY).toBe("https://eth-mainnet.g.alchemy.com/v2/abc");
    expect(parseEnv("A=x\t# tab before the note").A).toBe("x");
  });
  it("a quoted value keeps everything inside its quotes, # included", () => {
    expect(parseEnv('A="a #b"  # note').A).toBe("a #b");
    expect(parseEnv("B='c # d'").B).toBe("c # d");
  });
  it("a # with no space before it stays in the value; export and spaces around are handled", () => {
    expect(parseEnv("A=a#b").A).toBe("a#b");
    expect(parseEnv("  export B =ignored\nexport C= v ").C).toBe("v");
  });
  it("comment lines and blank lines set nothing", () => {
    expect(parseEnv("# A=1\n\n   \n")).toEqual({});
  });
});
