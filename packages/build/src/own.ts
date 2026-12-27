/**
 * A copy of a string that stands on its own. A word or a link text cut out of a page can keep the whole page in
 * memory for as long as it is kept, so whatever outlives the page it came from is copied with this.
 */
export const own = (value: string): string => Buffer.from(value).toString();
