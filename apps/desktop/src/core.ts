export interface Model {
  readonly devices: boolean
}

export type Msg =
  | { readonly kind: 'show_artifacts' }
  | { readonly kind: 'show_devices' }

export function initialModel(): Model {
  return { devices: false }
}

export function update(model: Model, msg: Msg): Model {
  switch (msg.kind) {
    case 'show_artifacts':
      return { ...model, devices: false }
    case 'show_devices':
      return { ...model, devices: true }
  }
}
