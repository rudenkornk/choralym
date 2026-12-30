function readResult(text: string): unknown {
  const blocks = [
    ...text.matchAll(/^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm),
  ];
  if (blocks.length !== 1 || blocks[0]?.[1] === undefined)
    throw new Error("Expected exactly one JSON result");
  return JSON.parse(blocks[0][1]);
}

type Ask = (prompt: string) => Promise<string>;

export function requestResult(ask: Ask, prompt: string): Promise<unknown>;
export function requestResult<T>(
  ask: Ask,
  prompt: string,
  retries: number,
  validate: (result: unknown) => T,
): Promise<T>;
export async function requestResult(
  ask: Ask,
  prompt: string,
  retries = 1,
  validate: (result: unknown) => unknown = (value) => value,
) {
  const format =
    "Put the result in exactly one fenced ```json code block. Keep any commentary outside it.";
  let message = `${prompt}\n${format}`;
  for (let attempt = 0; ; attempt++) {
    const text = await ask(message);
    try {
      return validate(readResult(text));
    } catch (error) {
      if (attempt >= retries) throw error;
      message = `Your response did not meet the output contract: ${String(error)}\nCorrect only the result. Do not repeat any work or use tools.\n${format}`;
    }
  }
}
