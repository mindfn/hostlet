declare module 'saxen' {
  type Decode = (text: string) => string;
  type Position = () => { line: number; column: number; data: string };
  export class Parser {
    ns(namespaces: Record<string, string>): void;
    on(event: 'openTag', callback: (name: string, attributes: () => Record<string, string>, decode: Decode, empty: boolean, context: Position) => void): void;
    on(event: 'closeTag', callback: (name: string, decode: Decode, empty: boolean, context: Position) => void): void;
    on(event: 'text', callback: (text: string, decode: Decode) => void): void;
    on(event: 'cdata', callback: (text: string) => void): void;
    parse(xml: string): void;
  }
}
