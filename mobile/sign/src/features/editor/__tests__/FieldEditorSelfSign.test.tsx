// M-A14 — the field editor's Sign Document look (`selfSign`): R-6 tool row, Find in
// Document listed by page, the red ✕ and grey handles on a selected field, Finish, and
// the arm request; the Send flow look is unchanged without the prop.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Dimensions, Pressable, Text, View } from 'react-native';

import { FieldEditor, SELF_CANVAS_MIN, SELF_CANVAS_MIN_EDITING, SELF_EXTRA_MAX_SHARE, SELF_EXTRA_MIN, selfExtraMaxHeight, type SelfSignChrome } from '../FieldEditor';
import { SELF_SIGN_TOOLS, selfSignTools } from '../fieldTypes';

jest.mock('../PdfPageView', () => ({
  PdfPageView: ({ children }: { children: React.ReactNode }) => {
    const { View: V } = jest.requireActual('react-native');
    return <V style={{ width: 300, height: 400 }}>{children}</V>;
  },
}));
jest.setTimeout(30_000);

const PAGE = { width: 612, height: 792 };
const words = (s: string) => s.split(' ').map((t, i) => ({ t, x: i / 20, y: 0.1, w: 0.04, h: 0.01 }));
const LAYER = {
  document_id: 'srv',
  pages: [
    { page: 1, words: words('This Lease Agreement is made between the Landlord and the Tenant') },
    { page: 2, words: words('The lease term is twelve months') },
  ],
};

function renderSelf(chrome: Partial<SelfSignChrome> = {}, extra: Partial<React.ComponentProps<typeof FieldEditor>> = {}) {
  const onFinish = jest.fn();
  const onFieldsChange = jest.fn();
  const props = {
    documents: [{ key: 'd1', title: 'Lease' }],
    recipients: [{ key: 'self', name: 'Sam Example' }],
    initialFields: [],
    loadAsset: async () => ({ base64: 'AAAA', pages: [PAGE, PAGE] }),
    onFieldsChange,
    findDocs: [{ docKey: 'd1', load: async () => LAYER }],
    hideRecipients: true,
    selfSign: { banner: null, onFinish, ...chrome },
    ...extra,
  } as React.ComponentProps<typeof FieldEditor>;
  const view = render(
    <View style={{ flex: 1 }}>
      <FieldEditor {...props} />
    </View>,
  );
  return { onFinish, onFieldsChange, props, view };
}

describe('M-A19-A1 tool row', () => {
  it('DocuSign order: signing marks, who-you-are fields, then free input', () => {
    expect(SELF_SIGN_TOOLS.map((x) => x.label)).toEqual([
      'Signature',
      'Initials',
      'Date',
      'Name',
      'First Name',
      'Last Name',
      'Email',
      'Company',
      'Title',
      'Textbox',
      'Checkbox',
    ]);
    expect(selfSignTools(['SIGNATURE', 'SIGN_DATE', 'TEXT']).map((x) => x.type)).toEqual(['SIGNATURE', 'SIGN_DATE', 'TEXT']);
  });
});

describe('FieldEditor selfSign', () => {
  it('no zoom, Undo or "More fields"; ▲▼, Finish and the page label', async () => {
    const { onFinish } = renderSelf();
    await act(async () => {});
    expect(screen.queryByLabelText('Zoom in')).toBeNull();
    expect(screen.queryByText('Undo')).toBeNull();
    expect(screen.queryByTestId('editor-more-fields')).toBeNull();
    fireEvent.press(screen.getByTestId('self-finish'));
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('self-page-label')).toHaveTextContent('Page 1 of 2');
  });

  it('a picked tool shows the hint; tapping the page places it, selected, with ✕ to remove', async () => {
    const { onFieldsChange } = renderSelf();
    await act(async () => {});
    fireEvent.press(screen.getByLabelText('Date field'));
    expect(screen.getByTestId('self-hint')).toHaveTextContent('Tap the document where the date goes');
    fireEvent.press(screen.getByTestId('self-place-center'));
    await waitFor(() => expect(onFieldsChange).toHaveBeenCalled());
    expect(onFieldsChange.mock.calls.at(-1)![0]).toHaveLength(1);
    fireEvent.press(screen.getByTestId('field-remove'));
    await waitFor(() => expect(onFieldsChange.mock.calls.at(-1)![0]).toHaveLength(0));
  });

  // APP-SELFSIGN-PANEL-1 (UAT date picker) — a tall value editor scrolls inside a capped area,
  // so its Save stays reachable and the panel never runs under the navigation bar.
  it('the selected field’s value editor scrolls inside a capped area and its Save can be pressed', async () => {
    const onSave = jest.fn();
    const tall = () => (
      <View>
        {Array.from({ length: 12 }, (_, i) => (
          <Text key={i}>{`Week ${i + 1}`}</Text>
        ))}
        <Pressable testID="value-save" onPress={onSave}>
          <Text>Save</Text>
        </Pressable>
      </View>
    );
    renderSelf({}, { renderSelectionExtra: tall });
    await act(async () => {});
    fireEvent.press(screen.getByLabelText('Date field'));
    fireEvent.press(screen.getByTestId('self-place-center'));
    const area = await screen.findByTestId('self-selection');
    const flat = [area.props.style].flat(Infinity).reduce((a: Record<string, unknown>, x: unknown) => ({ ...a, ...(x as object) }), {});
    // APP-SELFSIGN-PANEL-2 — before the layout is measured, a conservative quarter of the window.
    expect(flat.maxHeight).toBe(Math.round(Dimensions.get('window').height * 0.25));
    expect(SELF_EXTRA_MAX_SHARE).toBeLessThanOrEqual(0.5);
    // The rest of the panel stays: the tools and Finish.
    expect(screen.getByTestId('self-tools')).toBeTruthy();
    expect(screen.getByTestId('self-finish')).toBeTruthy();
    fireEvent.press(screen.getByTestId('value-save'));
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  // UAT 2026-12-02 (vc27, small phone + suggestions banner) — the value editor is the one part
  // of the sheet that gives way: it may shrink (and stays capped); the tool row and the Finish row
  // never shrink, so Save (inside the scrolling editor), the tools and Finish stay on screen.
  it('the value editor shrinks first; the tools and Finish never shrink', async () => {
    const tall = () => <View style={{ height: 2000 }} testID="tall-editor" />;
    renderSelf({}, { renderSelectionExtra: tall });
    await act(async () => {});
    fireEvent.press(screen.getByLabelText('Date field'));
    fireEvent.press(screen.getByTestId('self-place-center'));
    const area = await screen.findByTestId('self-selection');
    const flat = (st: unknown) => [st].flat(Infinity).reduce((a: Record<string, unknown>, x: unknown) => ({ ...a, ...(x as object) }), {});
    expect(flat(area.props.style)).toMatchObject({ flexShrink: 1, flexGrow: 0 });
    expect(flat(screen.getByTestId('editor-panel').props.style)).toMatchObject({ flexShrink: 1 });
    expect(flat(screen.getByTestId('self-tools-row').props.style)).toMatchObject({ flexShrink: 0 });
    expect(flat(screen.getByTestId('self-actions').props.style)).toMatchObject({ flexShrink: 0 });
    expect(screen.getByTestId('self-actions')).toContainElement(screen.getByTestId('self-finish'));
  });

  // APP-SELFSIGN-PANEL-2 A1 — Save closes the value editor: the screen sends a deselect request.
  it('a deselect request closes the value editor (once per id); the tools and Finish stay', async () => {
    const editor = () => <Text testID="value-editor">Pick a date</Text>;
    const r = renderSelf({}, { renderSelectionExtra: editor });
    await act(async () => {});
    fireEvent.press(screen.getByLabelText('Date field'));
    fireEvent.press(screen.getByTestId('self-place-center'));
    expect(await screen.findByTestId('self-selection')).toBeTruthy();
    r.view.rerender(
      <View style={{ flex: 1 }}>
        <FieldEditor {...r.props} selfSign={{ ...r.props.selfSign!, deselectRequest: 1 }} />
      </View>,
    );
    await act(async () => {});
    expect(screen.queryByTestId('self-selection')).toBeNull();
    expect(screen.getByTestId('self-tools')).toBeTruthy();
    expect(screen.getByTestId('self-finish')).toBeTruthy();
  });

  it('an arm request arms the tool once per id', async () => {
    renderSelf({ armRequest: { type: 'SIGNATURE', id: 1 } });
    await act(async () => {});
    expect(screen.getByTestId('self-tool-SIGNATURE').props.accessibilityState).toMatchObject({ selected: true });
  });

  it('a banner replaces the Find toolbar', async () => {
    const { Text } = jest.requireActual('react-native');
    renderSelf({ banner: <Text>Banner here</Text> });
    await act(async () => {});
    expect(screen.getByText('Banner here')).toBeTruthy();
    expect(screen.queryByLabelText('Find in document')).toBeNull();
  });

  it('Find in Document lists the matches by page with the words around them', async () => {
    renderSelf();
    await act(async () => {});
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Find in document'));
    });
    expect(screen.getByText('Find')).toBeTruthy();
    fireEvent.changeText(screen.getByTestId('find-input'), 'lease');
    await waitFor(() => expect(screen.getByTestId('find-count')).toHaveTextContent('2 matches · highlighted on the page'));
    expect(screen.getByTestId('find-result-0')).toHaveTextContent(/p\. 1.*This Lease Agreement/);
    expect(screen.getByTestId('find-result-1')).toHaveTextContent(/p\. 2.*The lease term/);
    fireEvent.press(screen.getByTestId('find-result-1'));
    expect(screen.queryByTestId('find-sheet')).toBeNull();
  });

  it('a tapped field is reported (e.g. an unadopted signature opens the adopt sheet)', async () => {
    const onFieldTap = jest.fn();
    renderSelf(
      { onFieldTap },
      { initialFields: [{ key: 'f1', docKey: 'd1', page: 0, recipientKey: 'self', type: 'SIGNATURE', required: true, x: 72, y: 600, width: 200, height: 46 }] },
    );
    await act(async () => {});
    fireEvent(screen.getByTestId('field-f1'), 'accessibilityTap');
    expect(onFieldTap).toHaveBeenCalledWith(expect.objectContaining({ key: 'f1' }));
  });
});

// APP-SELFSIGN-PANEL-2 P2-2 — the value editor gets the room the layout really leaves.
describe('selfExtraMaxHeight', () => {
  const W = 820;
  it('the reported small phone with the suggestions banner: fits instead of 40% of the window', () => {
    // Editor 640 high, banner + toolbar 180, panel's fixed parts (tools, Finish row, insets) 200.
    const h = selfExtraMaxHeight({ editorHeight: 640, topHeight: 180, panelFixedHeight: 200, canvasMinShare: SELF_CANVAS_MIN_EDITING, windowHeight: W });
    expect(h).toBe(Math.round(640 - 180 - 640 * 0.25 + 26 - 200));
    expect(h).toBeLessThan(Math.round(W * SELF_EXTRA_MAX_SHARE));
    // Editor + everything else never exceeds the editor height.
    expect(180 + 640 * 0.25 - 26 + 200 + h).toBeLessThanOrEqual(640);
  });
  it('a large phone: capped at the old 40% window share', () => {
    expect(selfExtraMaxHeight({ editorHeight: 1400, topHeight: 60, panelFixedHeight: 180, canvasMinShare: SELF_CANVAS_MIN_EDITING, windowHeight: 1500 })).toBe(600);
  });
  it('never below a usable floor; before measuring, a quarter of the window', () => {
    expect(selfExtraMaxHeight({ editorHeight: 300, topHeight: 200, panelFixedHeight: 200, canvasMinShare: SELF_CANVAS_MIN, windowHeight: W })).toBe(SELF_EXTRA_MIN);
    expect(selfExtraMaxHeight({ editorHeight: 0, topHeight: 0, panelFixedHeight: 0, canvasMinShare: SELF_CANVAS_MIN, windowHeight: W })).toBe(Math.round(W * 0.25));
  });
});
