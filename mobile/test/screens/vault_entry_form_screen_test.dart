import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import 'package:truthid_mobile/screens/vault_entry_form_screen.dart';
import 'package:truthid_mobile/services/vault_repository.dart';

import '../utils/l10n_test_app.dart';

// Repositório mockado, não real — VaultRepository faz I/O real de arquivo,
// que nunca resolve num widget test (mesmo motivo documentado em
// vault_entry_detail_screen_test.dart, achado na Sessão 98). O CRUD real já
// é coberto por vault_repository_test.dart.
class MockVaultRepository extends Mock implements VaultRepository {}

// Devolve sempre o mesmo arquivo, sem abrir o seletor do sistema.
class _FakeFilePicker extends FilePicker {
  @override
  Future<FilePickerResult?> pickFiles({
    String? dialogTitle,
    String? initialDirectory,
    FileType type = FileType.any,
    List<String>? allowedExtensions,
    Function(FilePickerStatus)? onFileLoading,
    bool allowCompression = false,
    int compressionQuality = 0,
    bool allowMultiple = false,
    bool withData = false,
    bool withReadStream = false,
    bool lockParentWindow = false,
    bool readSequential = false,
  }) async =>
      FilePickerResult([
        PlatformFile(
            name: 'novo.pdf', size: 3, bytes: Uint8List.fromList([1, 2, 3])),
      ]);
}

void main() {
  final documentEntry = VaultEntry(
    id: '1',
    site: '',
    url: '',
    username: '',
    password: '',
    notes: '',
    type: EntryType.document,
    document: const DocumentData(
      name: 'RG',
      fileName: 'rg.pdf',
      fileSizeBytes: 123,
      mimeType: 'application/pdf',
    ),
    createdAt: DateTime.now().toUtc(),
    updatedAt: DateTime.now().toUtc(),
  );

  late MockVaultRepository repo;

  setUpAll(() {
    registerFallbackValue(documentEntry);
    registerFallbackValue(Uint8List(0));
  });

  Future<void> tapSave(WidgetTester tester) async {
    final saveFinder = find.widgetWithText(ElevatedButton, 'Save');
    await tester.ensureVisible(saveFinder);
    await tester.pumpAndSettle();
    await tester.tap(saveFinder);
    await tester.pumpAndSettle();
  }

  setUp(() {
    repo = MockVaultRepository();
    when(() => repo.listProfileNames()).thenAnswer((_) async => <String>[]);
  });

  Widget buildScreen({VaultEntry? entry}) => wrapForTest(
        VaultEntryFormScreen(entry: entry, repository: repo),
      );

  ElevatedButton saveButton(WidgetTester tester) =>
      tester.widget<ElevatedButton>(find.widgetWithText(ElevatedButton, 'Save'));

  // Preenche os campos obrigatórios do tipo "address", nesta ordem — mirror
  // exato da ordem em que os TextField de endereço são renderizados no
  // formulário (VaultEntryFormScreen.build). Complemento/telefone (opcionais)
  // ficam de fora de propósito.
  Future<void> fillRequiredAddressFields(WidgetTester tester) async {
    final fields = find.byType(TextField);
    await tester.enterText(fields.at(0), 'Home'); // label
    await tester.enterText(fields.at(1), 'Alice'); // full name
    await tester.enterText(fields.at(2), 'Main St'); // street
    await tester.enterText(fields.at(3), '123'); // number
    await tester.enterText(fields.at(5), 'Downtown'); // neighborhood
    await tester.enterText(fields.at(6), 'Springfield'); // city
    await tester.enterText(fields.at(7), 'IL'); // state
    await tester.enterText(fields.at(8), '00000-000'); // zip code
    await tester.enterText(fields.at(9), 'US'); // country
    await tester.pump();
  }

  // P167: o formulário manda a data que abriu, e mostra a recusa.
  testWidgets('salvar uma entrada que mudou mostra o aviso e mantém o formulário',
      (tester) async {
    final opened = VaultEntry(
      id: '2',
      site: 'github.com',
      url: '',
      username: 'fab',
      password: 'antiga',
      notes: '',
      createdAt: DateTime.utc(2026, 1, 1),
      updatedAt: DateTime.utc(2026, 1, 2),
    );
    when(() => repo.updateEntry(any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt')))
        .thenThrow(VaultEntryChangedException());

    await tester.pumpWidget(buildScreen(entry: opened));
    await tester.pumpAndSettle();

    final saveFinder = find.widgetWithText(ElevatedButton, 'Save');
    await tester.ensureVisible(saveFinder);
    await tester.pumpAndSettle();
    await tester.tap(saveFinder);
    await tester.pumpAndSettle();

    expect(
      find.text('This entry changed after you opened it. Nothing was saved. '
          'Go back to the list and open it again.'),
      findsOneWidget,
    );
    expect(find.byType(VaultEntryFormScreen), findsOneWidget);
    expect(saveButton(tester).onPressed, isNotNull);
    verify(() => repo.updateEntry(any(), expectedUpdatedAt: opened.updatedAt))
        .called(1);
  });

  Future<void> pickNewFileAndSave(WidgetTester tester) async {
    // Antes de qualquer set, a leitura de `platform` lança; não há o que
    // restaurar.
    FilePicker.platform = _FakeFilePicker();
    await tester.pumpWidget(buildScreen(entry: documentEntry));
    await tester.pumpAndSettle();
    for (final button in ['Choose file', 'Change file']) {
      final finder = find.text(button);
      if (finder.evaluate().isEmpty) continue;
      await tester.ensureVisible(finder);
      await tester.tap(finder);
      await tester.pumpAndSettle();
    }
    expect(find.textContaining('novo.pdf'), findsWidgets);
    await tapSave(tester);
  }

  testWidgets('a recusa não grava o arquivo do documento', (tester) async {
    when(() => repo.updateEntry(any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt')))
        .thenThrow(VaultEntryChangedException());

    await pickNewFileAndSave(tester);

    expect(find.textContaining('Nothing was saved'), findsOneWidget);
    verifyNever(() => repo.writeDocumentBlob(any(), any()));
  });

  // A entrada foi salva na 1ª tentativa; só o arquivo falhou. A 2ª não pode
  // ser recusada por causa da própria gravação.
  testWidgets('se gravar o arquivo falhar, salvar de novo não é recusado',
      (tester) async {
    final savedAt = DateTime.utc(2026, 5, 5);
    when(() => repo.updateEntry(any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt')))
        .thenAnswer((i) async => (i.positionalArguments.single as VaultEntry)
            .copyWith(updatedAt: savedAt));
    var failures = 1;
    when(() => repo.writeDocumentBlob(any(), any())).thenAnswer((_) async {
      if (failures-- > 0) throw Exception('disco cheio');
      return Uint8List(0);
    });

    await pickNewFileAndSave(tester);
    expect(find.textContaining('disco cheio'), findsOneWidget);
    await tapSave(tester);

    final dates = verify(() => repo.updateEntry(any(),
            expectedUpdatedAt: captureAny(named: 'expectedUpdatedAt')))
        .captured;
    expect(dates, [documentEntry.updatedAt, savedAt]);
    verify(() => repo.writeDocumentBlob('1', any())).called(2);
  });

  testWidgets('trocar de chip mostra/esconde o grupo de campo certo', (tester) async {
    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    expect(find.text('Site *'), findsOneWidget);
    expect(find.text('Street *'), findsNothing);

    await tester.tap(find.text('🏠 Address'));
    await tester.pump();

    expect(find.text('Site *'), findsNothing);
    expect(find.text('Street *'), findsOneWidget);
  });

  testWidgets('Salvar fica desabilitado até os campos obrigatórios do tipo endereço', (tester) async {
    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    await tester.tap(find.text('🏠 Address'));
    await tester.pump();

    expect(saveButton(tester).onPressed, isNull);

    await fillRequiredAddressFields(tester);

    expect(saveButton(tester).onPressed, isNotNull);
  });

  testWidgets(
    'editar um documento e trocar pro tipo endereço zera o grupo document ao salvar '
    '(regressão: mesmo bug achado no Desktop na 15.2)',
    (tester) async {
      when(() => repo.updateEntry(any(),
              expectedUpdatedAt: any(named: 'expectedUpdatedAt')))
          .thenAnswer((invocation) async => invocation.positionalArguments.single as VaultEntry);

      await tester.pumpWidget(buildScreen(entry: documentEntry));
      await tester.pumpAndSettle();

      await tester.tap(find.text('🏠 Address'));
      await tester.pump();
      await fillRequiredAddressFields(tester);

      final saveFinder = find.widgetWithText(ElevatedButton, 'Save');
      await tester.ensureVisible(saveFinder);
      await tester.pumpAndSettle();
      await tester.tap(saveFinder);
      await tester.pumpAndSettle();

      final captured = verify(() => repo.updateEntry(captureAny(),
          expectedUpdatedAt: any(named: 'expectedUpdatedAt'))).captured;
      expect(captured, hasLength(1));
      final saved = captured.single as VaultEntry;
      expect(saved.type, EntryType.address);
      expect(saved.document, isNull);
      expect(saved.address?.city, 'Springfield');
    },
  );
}
