/** The one function the workflow tests read YAML with. js-yaml ships no types of its own. */
declare module "js-yaml" {
  export function load(text: string): unknown;
}
