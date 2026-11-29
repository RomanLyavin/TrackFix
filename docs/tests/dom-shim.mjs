// Minimal DOMParser/XMLSerializer for dependency-free Node regressions.
// It implements the small subset used by docs/js/core/gpx.js, including
// detection of unbound namespace prefixes (the web bug being regression-tested).

const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';

class NodeList extends Array {
  item(index) {
    return this[index] ?? null;
  }
}

class NamedNodeMap extends Array {
  item(index) {
    return this[index] ?? null;
  }
}

class DomNode {
  constructor(document) {
    this.ownerDocument = document;
    this.childNodes = new NodeList();
  }

  get textContent() {
    return this.childNodes.map((node) => node.textContent).join('');
  }

  set textContent(value) {
    this.childNodes = new NodeList();
    if (value != null && value !== '') {
      this.childNodes.push(new TextNode(String(value), this.ownerDocument));
    }
  }

  appendChild(node) {
    this.childNodes.push(node);
    return node;
  }

  insertBefore(node, reference) {
    const index = reference ? this.childNodes.indexOf(reference) : -1;
    if (index < 0) return this.appendChild(node);
    this.childNodes.splice(index, 0, node);
    return node;
  }
}

class TextNode extends DomNode {
  constructor(value, document) {
    super(document);
    this.nodeType = 3;
    this.nodeName = '#text';
    this._text = String(value);
  }

  get textContent() {
    return this._text;
  }

  set textContent(value) {
    this._text = String(value ?? '');
  }
}

class Attr {
  constructor(name, value, namespaceURI = null) {
    const colon = name.indexOf(':');
    this.name = name;
    this.value = value;
    this.namespaceURI = namespaceURI;
    this.prefix = colon >= 0 ? name.slice(0, colon) : '';
    this.localName = colon >= 0 ? name.slice(colon + 1) : name;
  }
}

class Element extends DomNode {
  constructor(document, name, namespaceURI = null) {
    super(document);
    const colon = name.indexOf(':');
    this.nodeType = 1;
    this.nodeName = name;
    this.prefix = colon >= 0 ? name.slice(0, colon) : '';
    this.localName = colon >= 0 ? name.slice(colon + 1) : name;
    this.namespaceURI = namespaceURI;
    this.attributes = new NamedNodeMap();
  }

  getAttribute(name) {
    const attribute = this.attributes.find((item) => item.name === name);
    return attribute ? attribute.value : null;
  }

  setAttribute(name, value) {
    const existing = this.attributes.find((item) => item.name === name);
    if (existing) existing.value = String(value);
    else this.attributes.push(new Attr(name, String(value)));
  }

  setAttributeNS(namespaceURI, name, value) {
    const existing = this.attributes.find((item) => item.name === name);
    if (existing) {
      existing.value = String(value);
      existing.namespaceURI = namespaceURI;
      return;
    }
    this.attributes.push(new Attr(name, String(value), namespaceURI));
  }

  getElementsByTagName(name) {
    const result = new NodeList();
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) continue;
        if (name === '*' || child.nodeName === name || child.localName === name) {
          result.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return result;
  }

  cloneNode(deep = false) {
    const clone = new Element(this.ownerDocument, this.nodeName, this.namespaceURI);
    for (const attribute of this.attributes) {
      clone.attributes.push(new Attr(attribute.name, attribute.value, attribute.namespaceURI));
    }
    if (deep) {
      for (const child of this.childNodes) {
        clone.appendChild(child.nodeType === 1 ? child.cloneNode(true) :
          new TextNode(child.textContent, this.ownerDocument));
      }
    }
    return clone;
  }
}

class Document {
  constructor() {
    this.nodeType = 9;
    this.childNodes = new NodeList();
    this.documentElement = null;
  }

  getElementsByTagName(name) {
    return this.documentElement ? this.documentElement.getElementsByTagName(name) : new NodeList();
  }

  appendChild(node) {
    this.childNodes.push(node);
    return node;
  }

  createElement(name) {
    return new Element(this, name);
  }

  createElementNS(namespaceURI, name) {
    return new Element(this, name, namespaceURI || null);
  }

  createTextNode(value) {
    return new TextNode(value, this);
  }
}

function escapeText(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(value) {
  return escapeText(value).replace(/"/g, '&quot;');
}

function tagEnd(text, from) {
  let quote = null;
  for (let index = from; index < text.length; index++) {
    const character = text[index];
    if (quote) {
      if (character === quote) quote = null;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      return index;
    }
  }
  return -1;
}

function startTag(text) {
  const attributes = new NamedNodeMap();
  const body = text.trim();
  const nameMatch = /^([^\s/>]+)/.exec(body);
  if (!nameMatch) throw new Error('bad start tag');
  const attributePattern = /([^\s=/>]+)\s*=\s*(["'])([\s\S]*?)\2/g;
  let match;
  while ((match = attributePattern.exec(body)) !== null) {
    const attribute = new Attr(match[1], match[3]);
    if (attribute.name === 'xmlns' || attribute.prefix === 'xmlns') {
      attribute.namespaceURI = XMLNS_NS;
    }
    attributes.push(attribute);
  }
  return {
    name: nameMatch[1],
    attributes,
    selfClosing: /\/\s*$/.test(body)
  };
}

function namespaceFor(name, scope) {
  const colon = name.indexOf(':');
  const prefix = colon >= 0 ? name.slice(0, colon) : '';
  if (prefix === 'xml') return 'http://www.w3.org/XML/1998/namespace';
  return scope.has(prefix) ? scope.get(prefix) : null;
}

function checkPrefix(name, scope) {
  const colon = name.indexOf(':');
  if (colon < 0) return;
  const prefix = name.slice(0, colon);
  if (prefix !== 'xml' && prefix !== 'xmlns' && !scope.has(prefix)) {
    throw new Error(`unbound prefix ${prefix}`);
  }
}

function parseDocument(text) {
  const document = new Document();
  const stack = [];
  const scopes = [new Map()];
  let index = 0;

  const appendText = (value) => {
    if (!value) return;
    const parent = stack.length ? stack[stack.length - 1] : document;
    parent.appendChild(new TextNode(value, document));
  };

  while (index < text.length) {
    const less = text.indexOf('<', index);
    if (less < 0) {
      appendText(text.slice(index));
      break;
    }
    if (less > index) appendText(text.slice(index, less));
    const greater = tagEnd(text, less);
    if (greater < 0) throw new Error('unterminated tag');
    const raw = text.slice(less + 1, greater).trim();
    index = greater + 1;

    if (raw.startsWith('?') || raw.startsWith('!')) continue;
    if (raw.startsWith('/')) {
      stack.pop();
      scopes.pop();
      if (stack.length === 0 && document.documentElement === null) {
        throw new Error('unexpected closing tag');
      }
      continue;
    }

    const { name, attributes, selfClosing } = startTag(raw);
    const scope = new Map(scopes[scopes.length - 1]);
    for (const attribute of attributes) {
      if (attribute.name === 'xmlns') scope.set('', attribute.value);
      else if (attribute.prefix === 'xmlns') scope.set(attribute.localName, attribute.value);
    }
    checkPrefix(name, scope);
    for (const attribute of attributes) checkPrefix(attribute.name, scope);
    const element = new Element(document, name, namespaceFor(name, scope));
    for (const attribute of attributes) element.attributes.push(attribute);
    const parent = stack.length ? stack[stack.length - 1] : document;
    parent.appendChild(element);
    if (!document.documentElement) document.documentElement = element;
    if (selfClosing) continue;
    stack.push(element);
    scopes.push(scope);
  }
  if (stack.length) throw new Error('unterminated element');
  return document;
}

function errorDocument(message) {
  const document = new Document();
  const error = new Element(document, 'parsererror');
  error.textContent = message;
  document.documentElement = error;
  return document;
}

export class DOMParser {
  parseFromString(text) {
    try {
      return parseDocument(String(text));
    } catch (error) {
      return errorDocument(error.message);
    }
  }
}

function declaredPrefixes(element, inherited) {
  const result = new Map(inherited);
  for (const attribute of element.attributes) {
    if (attribute.name === 'xmlns') result.set('', attribute.value);
    else if (attribute.prefix === 'xmlns') result.set(attribute.localName, attribute.value);
  }
  return result;
}

function serialize(element, inherited) {
  const scope = declaredPrefixes(element, inherited);
  const attributes = [...element.attributes];
  if (element.namespaceURI && element.namespaceURI !== XMLNS_NS &&
      scope.get(element.prefix) !== element.namespaceURI) {
    attributes.push(new Attr(
      element.prefix ? `xmlns:${element.prefix}` : 'xmlns',
      element.namespaceURI,
      XMLNS_NS
    ));
  }
  const rendered = attributes
    .map((attribute) => ` ${attribute.name}="${escapeAttr(attribute.value)}"`)
    .join('');
  const children = element.childNodes.map((child) => {
    if (child.nodeType === 1) return serialize(child, scope);
    return escapeText(child.textContent);
  }).join('');
  return `<${element.nodeName}${rendered}>${children}</${element.nodeName}>`;
}

export class XMLSerializer {
  serializeToString(node) {
    if (!node) return '';
    if (node.nodeType === 3) return escapeText(node.textContent);
    return serialize(node, new Map());
  }
}

export function installDomShim() {
  globalThis.DOMParser ??= DOMParser;
  globalThis.XMLSerializer ??= XMLSerializer;
}
