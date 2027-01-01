import { fromBinary } from "@bufbuild/protobuf";
import {
  type DescriptorProto,
  type FieldDescriptorProto,
  FieldDescriptorProto_Type,
  FileDescriptorSetSchema,
  type SourceCodeInfo,
} from "@bufbuild/protobuf/wkt";

const path = process.argv[2];
if (path === undefined) {
  throw new Error("Expected a compiled Protobuf descriptor set");
}

const descriptors = fromBinary(
  FileDescriptorSetSchema,
  new Uint8Array(await Bun.file(path).arrayBuffer()),
);
const wildcardTypes = new Set([
  ".google.protobuf.Any",
  ".google.protobuf.ListValue",
  ".google.protobuf.Struct",
  ".google.protobuf.Value",
]);

for (const file of descriptors.file) {
  const locations = new Map(
    file.sourceCodeInfo?.location.map((location) => [location.path.join("."), location]),
  );
  const report = (diagnostic: string, location: SourceCodeInfo["location"][number] | undefined) => {
    const [line = 0, column = 0] = location?.span ?? [];
    console.error(`${file.name}:${String(line + 1)}:${String(column + 1)}: ${diagnostic}`);
    process.exitCode = 1;
  };
  const inspect = (
    field: FieldDescriptorProto,
    scope: string,
    location: SourceCodeInfo["location"][number] | undefined,
  ) => {
    if (wildcardTypes.has(field.typeName)) {
      report(
        `FIELD_NO_WILDCARD: ${scope}${field.name} must use a typed field instead of ${field.typeName}`,
        location,
      );
    }

    if (
      (field.type === FieldDescriptorProto_Type.STRING ||
        field.type === FieldDescriptorProto_Type.BYTES) &&
      field.name.endsWith("_json")
    ) {
      report(`FIELD_NO_JSON_STRING: ${scope}${field.name} must use typed message fields`, location);
    }
  };
  const message = (descriptor: DescriptorProto, scope: string, prefix: string) => {
    const qualified = `${scope}${descriptor.name}.`;
    for (const [index, field] of descriptor.field.entries()) {
      inspect(field, qualified, locations.get(`${prefix}.2.${String(index)}`));
    }
    for (const [index, field] of descriptor.extension.entries()) {
      inspect(field, qualified, locations.get(`${prefix}.6.${String(index)}`));
    }
    for (const [index, nested] of descriptor.nestedType.entries()) {
      message(nested, qualified, `${prefix}.3.${String(index)}`);
    }
  };
  const scope = file.package === "" ? "" : `${file.package}.`;
  for (const [index, descriptor] of file.messageType.entries()) {
    message(descriptor, scope, `4.${String(index)}`);
  }
  for (const [index, field] of file.extension.entries()) {
    inspect(field, scope, locations.get(`7.${String(index)}`));
  }
  for (const [serviceIndex, service] of file.service.entries()) {
    for (const [methodIndex, method] of service.method.entries()) {
      const location = locations.get(`6.${String(serviceIndex)}.2.${String(methodIndex)}`);
      for (const [role, type] of [
        ["request", method.inputType],
        ["response", method.outputType],
      ] as const) {
        if (wildcardTypes.has(type)) {
          report(
            `RPC_NO_WILDCARD: ${scope}${service.name}.${method.name} ${role} must use a typed message instead of ${type}`,
            location,
          );
        }
      }
    }
  }
}
