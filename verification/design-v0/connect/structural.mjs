const sdk = /^(@anthropic-ai\/claude-agent-sdk|@earendil-works\/pi-coding-agent)(\/|$)/u;
const timers = new Set(["setAlarm", "alarm", "setInterval", "setTimeout"]);
const identity = new Set(["randomUUID", "randomUUIDv7", "uuidv7", "uuidv4", "v7", "v4", "nanoid", "ulid"]);
const functionTypes = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const routingMethods = new Set(["use", "model", "guard", "derive", "onError", "get", "post", "put", "patch", "delete", "compile"]);
const typeWrappers = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion"]);

const nameOf = (node) => (node?.type === "Identifier" ? node.name : node?.type === "Literal" ? node.value : undefined);
const memberName = (node) => (node.type === "MemberExpression" ? (node.computed ? node.property.value : nameOf(node.property)) : undefined);
const memberOf = (node, name) => node?.type === "MemberExpression" && node.object.type === "Identifier" && node.object.name === name;
const unwrap = (input) => {
  let node = input;
  while (node && typeWrappers.has(node.type)) node = node.expression;
  return node;
};
const insideFunction = (node) => {
  for (let parent = node.parent; parent; parent = parent.parent) if (functionTypes.has(parent.type)) return true;
  return false;
};
const immutable = (value, file, source, seen) => {
  if (value.type === "Identifier") {
    const binding = source.getScope(value).set.get(value.name);
    const declaration = binding?.defs[0]?.node;
    // Local exports are checked at their declarations; an import has no initializer here.
    if (declaration?.type === "ImportSpecifier" && declaration.parent.source.value.startsWith(".")) return true;
    if (!declaration?.init || declaration.parent.kind !== "const" || seen.has(declaration)) return false;
    return staticBinding(file, unwrap(declaration.init), source, new Set([...seen, declaration]));
  }
  const child = (item) => item && staticBinding(file, unwrap(item.type === "SpreadElement" ? item.argument : item), source, seen);
  if (value.type === "Literal") return !value.regex || !/[gy]/u.test(value.regex.flags);
  if (value.type === "UnaryExpression") return value.operator !== "delete" && child(value.argument);
  if (value.type === "BinaryExpression") return child(value.left) && child(value.right);
  if (value.type === "TemplateLiteral") return value.expressions.every(child);
  if (functionTypes.has(value.type)) return true;
  if (value.type !== "CallExpression" || !memberOf(value.callee, "Object") || memberName(value.callee) !== "freeze") return false;
  const data = unwrap(value.arguments[0]);
  if (data?.type === "ArrayExpression") return data.elements.every(child);
  if (data?.type === "ObjectExpression")
    return data.properties.every((item) => (item.type === "SpreadElement" ? child(item) : item.kind === "init" && child(item.value)));
  return false;
};
const router = (input) => {
  let value = input;
  while (value.type === "CallExpression" && value.callee.type === "MemberExpression" && routingMethods.has(memberName(value.callee)))
    value = value.callee.object;
  return value.type === "NewExpression" && value.callee.name === "Elysia";
};
function staticBinding(file, value, source, seen = new Set()) {
  if (immutable(value, file, source, seen) || router(value)) return true;
  if (file === "features/contract/model.ts") {
    return value.type === "CallExpression" && (memberOf(value.callee, "t") || ["id", "strict"].includes(value.callee.name));
  }
  if (file !== "features/storage/schema.ts") return false;
  let builder = value;
  while (builder.type === "CallExpression" && ["on", "where"].includes(memberName(builder.callee))) builder = builder.callee.object;
  return builder.type === "CallExpression" && ["sqliteTable", "index", "uniqueIndex"].includes(builder.callee.name);
}

const objectHandles = new Map([
  ["db", "Db"],
  ["settings", "Settings"],
]);
const envSettings = new Map([
  ["leaseTtl", "LEASE_TTL"],
  ["notifyLimit", "NOTIFY_LIMIT"],
  ["notifyInterval", "NOTIFY_INTERVAL"],
]);
function handleType(field) {
  const type = field.typeAnnotation?.typeAnnotation?.typeName?.name;
  return type === "R2Bucket" || (type && objectHandles.get(nameOf(field.key)) === type);
}
function isHandleInitializer(name, value, owner) {
  if (memberOf(value, "env"))
    return owner.body.body.some(
      (field) =>
        field.type === "PropertyDefinition" &&
        nameOf(field.key) === name &&
        field.typeAnnotation?.typeAnnotation?.typeName?.name === "R2Bucket",
    );
  if (name === "db") {
    return (
      value.type === "CallExpression" &&
      value.callee.name === "drizzle" &&
      memberOf(value.arguments[0], "ctx") &&
      memberName(value.arguments[0]) === "storage"
    );
  }
  return (
    name === "settings" &&
    value.type === "ObjectExpression" &&
    value.properties.length === envSettings.size &&
    new Set(value.properties.map((item) => nameOf(item.key))).size === envSettings.size &&
    value.properties.every((item) => {
      const setting = envSettings.get(nameOf(item.key));
      const call = item.value;
      if (!setting || call?.type !== "CallExpression" || call.callee.name !== "Number" || call.arguments.length !== 1) return false;
      const arg = call.arguments[0];
      const fallback = arg.type === "LogicalExpression" && arg.operator === "??";
      const input = fallback ? arg.left : arg;
      return (
        memberOf(input, "env") &&
        memberName(input) === setting &&
        (!fallback || (arg.right.type === "Literal" && ["number", "string"].includes(typeof arg.right.value)))
      );
    })
  );
}

const mutators = new Set([
  "add",
  "set",
  "clear",
  "delete",
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
]);
function rootOf(target) {
  let root = unwrap(target);
  while (root?.type === "MemberExpression") root = unwrap(root.object);
  return root;
}

function moduleBinding(source, target, seen = new Set()) {
  const root = rootOf(target);
  if (root?.type !== "Identifier" || seen.has(root)) return false;
  seen.add(root);
  for (let scope = source.getScope(root); scope; scope = scope.upper) {
    const binding = scope.set.get(root.name);
    if (!binding) continue;
    if (scope.type === "module" || scope.type === "global") return true;
    const declaration = binding.defs[0]?.node;
    return declaration?.type === "VariableDeclarator" && moduleBinding(source, declaration.init, seen);
  }
  return false;
}

export default {
  meta: { name: "nirvana" },
  rules: {
    boundaries: {
      create(context) {
        if (context.filename.endsWith(".test.ts") || context.filename.endsWith(".d.ts")) return {};
        const [, pkg, relative] = /(?:^|\/)packages\/([^/]+)\/src\/(.+)$/u.exec(context.filename) ?? [];
        const cp = pkg === "nirvanad";
        const worker = pkg === "workspaced";
        const allocator = cp && relative === "control-object.ts";
        const check = (node, name) => {
          if (typeof name !== "string") return;
          if (pkg !== "agents" && sdk.test(name)) context.report({ node, message: "§3.4 SDK outside adapter" });
          if (
            cp &&
            timers.has(name) &&
            (node.type === "Identifier" || node.parent.property === node || node.parent.type === "MethodDefinition")
          )
            context.report({ node, message: "§3.8 control-plane timer" });
          if (pkg && (identity.has(name) || name === "uuid") && !(allocator && (name === "v7" || name === "uuid")))
            context.report({ node, message: "§3.6 identity outside control-plane UUID v7 allocator" });
          if (!worker && !cp) return;
          const field =
            ["MemberExpression", "Property", "PropertyDefinition", "TSPropertySignature"].includes(node.parent.type) &&
            (node.parent.key === node || node.parent.property === node);
          const sql =
            /\b(?:select\b[^;]*\bfrom|insert\s+into|update\s+\S+\s+set|create\s+(?:table|index)|order\s+by|group\s+by)\b/iu.test(name) ||
            (node.type === "TemplateElement" && node.parent.parent.type === "TaggedTemplateExpression");
          if (
            ((field || sql) && /\b(?:_?rowid_?|seq|sequence|fencing_token|fence_number)\b/iu.test(name)) ||
            /order\s+by\s+\w*\.?\w+_at\b/iu.test(name)
          )
            context.report({ node, message: "§3.5 non-UUID ordering or fencing" });
        };
        const reportModule = (node) => context.report({ node, message: "§3.8 mutable control-plane module state" });
        const reportField = (node) => context.report({ node, message: "§3.8 mutable control-plane field" });
        const checkWrite = (node, target) => {
          if (!cp) return;
          if (!insideFunction(node)) return reportModule(node);
          if (moduleBinding(context.sourceCode, target)) return reportModule(node);
          if (rootOf(target)?.type !== "ThisExpression") return;
          const method = node.parent?.parent?.parent?.parent;
          if (
            allocator &&
            target.object.type === "ThisExpression" &&
            node.operator === "=" &&
            method?.type === "MethodDefinition" &&
            method.kind === "constructor" &&
            method.parent.parent.id?.name === "ControlObject" &&
            isHandleInitializer(memberName(target), node.right, method.parent.parent)
          )
            return;
          reportField(node);
        };
        return {
          Identifier(node) {
            check(node, node.name);
            if (cp && ["globalThis", "global", "self"].includes(node.name) && node.parent.type !== "TSModuleDeclaration")
              context.report({ node, message: "§3.8 control-plane global state access" });
          },
          Literal(node) {
            check(node, node.value);
          },
          TemplateElement(node) {
            check(node, node.value.cooked);
          },
          CallExpression(node) {
            const { callee } = node;
            if (
              cp &&
              memberName(callee) === "orderBy" &&
              node.arguments.some((arg) => {
                const expression = context.sourceCode.getText(arg);
                if (/\b(?:\w+_at|\w+At|_?rowid_?|seq|sequence|fencing_token|fence_number)\b/u.test(expression)) return true;
                const column = /^(?:(?:asc|desc)\()?(?:[$\w]+\.)+([$\w]+)\)?$/u.exec(expression)?.[1];
                return column !== undefined && !/^(?:id|priority|weight|\w+_id|\w+Id)$/u.test(column);
              })
            )
              context.report({ node, message: "§3.5 order by UUID id only" });
            if (!cp) return;
            if (memberOf(callee, "Object") || memberOf(callee, "Reflect")) {
              if (["assign", "defineProperty", "defineProperties", "set", "deleteProperty", "setPrototypeOf"].includes(memberName(callee)))
                checkWrite(node, node.arguments[0]);
            } else if (mutators.has(memberName(callee)) && moduleBinding(context.sourceCode, callee.object)) reportModule(node);
          },
          VariableDeclaration(node) {
            if (!cp || node.declare || insideFunction(node)) return;
            if (
              node.kind !== "const" ||
              node.declarations.some(({ init }) => !init || !staticBinding(relative, unwrap(init), context.sourceCode))
            )
              reportModule(node);
          },
          ExportDefaultDeclaration(node) {
            const value = unwrap(node.declaration);
            if (
              cp &&
              value.type !== "Identifier" &&
              !value.type.endsWith("Declaration") &&
              !staticBinding(relative, value, context.sourceCode)
            )
              reportModule(node);
          },
          PropertyDefinition(node) {
            if (!cp) return;
            if (
              allocator &&
              node.parent.parent.id?.name === "ControlObject" &&
              handleType(node) &&
              node.readonly &&
              !node.static &&
              !node.value
            )
              return;
            reportField(node);
          },
          TSParameterProperty(node) {
            if (cp) reportField(node);
          },
          AssignmentExpression(node) {
            checkWrite(node, node.left);
          },
          UpdateExpression(node) {
            checkWrite(node, node.argument);
          },
          UnaryExpression(node) {
            if (node.operator === "delete") checkWrite(node, node.argument);
          },
        };
      },
    },
  },
};
