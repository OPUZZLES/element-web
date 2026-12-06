/*
Copyright 2024 New Vector Ltd.
Copyright 2022, 2023 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE files in the repository root for full details.
*/

// @vitest-environment happy-dom

import React from "react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
    ConnectionError,
    type IProtocol,
    type IPublicRoomsChunkRoom,
    JoinRule,
    type MatrixClient,
    type Room,
    RoomMember,
} from "matrix-js-sdk/src/matrix";
import { KnownMembership } from "matrix-js-sdk/src/types";
import { sanitizeHtml } from "@element-hq/element-web-shared-utils";
import { act, fireEvent, render, screen, waitFor, within } from "test-utils-rtl";
import { flushPromisesWithFakeTimers, mkRoom, stubClient } from "test-utils";

import SpotlightDialog from "./SpotlightDialog";
import { Filter } from "./Filter";
import { MatrixClientPeg } from "../../../../MatrixClientPeg";
import { LocalRoom, LOCAL_ROOM_ID_PREFIX } from "../../../../models/LocalRoom";
import { DirectoryMember, startDmOnFirstMessage } from "../../../../utils/direct-messages";
import DMRoomMap from "../../../../utils/DMRoomMap";
import SettingsStore from "../../../../settings/SettingsStore";
import { SettingLevel } from "../../../../settings/SettingLevel";
import defaultDispatcher from "../../../../dispatcher/dispatcher";
import SdkConfig from "../../../../SdkConfig";
import { Action } from "../../../../dispatcher/actions";
import { BreadcrumbsStore } from "../../../../stores/BreadcrumbsStore";
import { MetaSpace } from "../../../../stores/spaces";
import { SDKContextClass } from "../../../../contexts/SDKContextClass";
import { shouldShowComponent } from "../../../../customisations/helpers/UIComponents";
import { UIComponent } from "../../../../settings/UIFeature";

vi.useFakeTimers({ shouldAdvanceTime: true });

vi.mock("../../../../utils/Feedback");

vi.mock("../../../../customisations/helpers/UIComponents", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../../../customisations/helpers/UIComponents")>();
    return { shouldShowComponent: vi.fn(original.shouldShowComponent) };
});

vi.mock("../../../../utils/direct-messages", async () => ({
    // @ts-ignore
    ...(await vi.importActual("../../../../utils/direct-messages")),
    startDmOnFirstMessage: vi.fn(),
}));

vi.mock("../../../../dispatcher/dispatcher", () => ({
    default: {
        register: vi.fn(),
        dispatch: vi.fn(),
    },
}));

interface IUserChunkMember {
    user_id: string;
    display_name?: string;
    avatar_url?: string;
}

interface MockClientOptions {
    userId?: string;
    homeserver?: string;
    thirdPartyProtocols?: Record<string, IProtocol>;
    rooms?: IPublicRoomsChunkRoom[];
    members?: RoomMember[];
    users?: IUserChunkMember[];
}

function mockClient({
    userId = "testuser",
    homeserver = "example.tld",
    thirdPartyProtocols = {},
    rooms = [],
    members = [],
    users = [],
}: MockClientOptions = {}): MatrixClient {
    stubClient();
    const cli = MatrixClientPeg.safeGet();
    cli.getUserId = vi.fn(() => userId);
    cli.getDomain = vi.fn(() => homeserver);
    cli.getHomeserverUrl = vi.fn(() => homeserver);
    cli.getThirdpartyProtocols = vi.fn(() => Promise.resolve(thirdPartyProtocols));
    cli.publicRooms = vi.fn((options) => {
        const searchTerm = options?.filter?.generic_search_term?.toLowerCase();
        const chunk = rooms.filter(
            (it) =>
                !searchTerm ||
                it.room_id.toLowerCase().includes(searchTerm) ||
                it.name?.toLowerCase().includes(searchTerm) ||
                sanitizeHtml(it?.topic || "", { allowedTags: [] })
                    .toLowerCase()
                    .includes(searchTerm) ||
                it.canonical_alias?.toLowerCase().includes(searchTerm) ||
                it.aliases?.find((alias) => alias.toLowerCase().includes(searchTerm)),
        );
        return Promise.resolve({
            chunk,
            total_room_count_estimate: chunk.length,
        });
    });
    cli.searchUserDirectory = vi.fn(({ term, limit }) => {
        const searchTerm = term?.toLowerCase();
        const results = users.filter(
            (it) =>
                !searchTerm ||
                it.user_id.toLowerCase().includes(searchTerm) ||
                it.display_name?.toLowerCase().includes(searchTerm),
        );
        return Promise.resolve({
            results: results.slice(0, limit ?? +Infinity),
            limited: !!limit && limit < results.length,
        });
    });
    cli.getProfileInfo = vi.fn(async (userId) => {
        const member = members.find((it) => it.userId === userId);
        if (member) {
            return Promise.resolve({
                displayname: member.rawDisplayName,
                avatar_url: member.getMxcAvatarUrl(),
            });
        } else {
            return Promise.reject();
        }
    });
    return cli;
}

describe("Spotlight Dialog", () => {
    const testPerson: IUserChunkMember = {
        user_id: "@janedoe:matrix.org",
        display_name: "Jane Doe",
        avatar_url: undefined,
    };

    const testPublicRoom: IPublicRoomsChunkRoom = {
        room_id: "!room247:matrix.org",
        name: "Room #247",
        topic: "We hope you'll have a <b>shining</b> experience!",
        world_readable: false,
        num_joined_members: 1,
        guest_can_join: false,
    };

    const testDMRoomId = "!testDM:example.com";
    const testDMUserId = "@alice:matrix.org";

    let testRoom: Room;
    let testDM: Room;
    let testLocalRoom: LocalRoom;

    let mockedClient: MatrixClient;

    beforeEach(() => {
        SdkConfig.reset();
        localStorage.clear();
        SettingsStore.reset();
        mockedClient = mockClient({ rooms: [testPublicRoom], users: [testPerson] });
        testRoom = mkRoom(mockedClient, "!test23:example.com");
        vi.mocked(testRoom.getMyMembership).mockReturnValue(KnownMembership.Join);
        testLocalRoom = new LocalRoom(LOCAL_ROOM_ID_PREFIX + "test23", mockedClient, mockedClient.getUserId()!);
        testLocalRoom.updateMyMembership(KnownMembership.Join);
        vi.mocked(mockedClient.getVisibleRooms).mockReturnValue([testRoom, testLocalRoom]);

        vi.spyOn(DMRoomMap, "shared").mockReturnValue({
            getUserIdForRoomId: vi.fn(),
        } as unknown as DMRoomMap);

        testDM = mkRoom(mockedClient, testDMRoomId);
        testDM.name = "Chat with Alice";
        vi.mocked(testDM.getMyMembership).mockReturnValue(KnownMembership.Join);

        vi.mocked(DMRoomMap.shared().getUserIdForRoomId).mockImplementation((roomId: string) => {
            if (roomId === testDMRoomId) {
                return testDMUserId;
            }
            return undefined;
        });

        vi.mocked(mockedClient.getVisibleRooms).mockReturnValue([testRoom, testLocalRoom, testDM]);
    });

    it("should not fall into a filter when the query matches nothing", async () => {
        render(<SpotlightDialog initialText="zzzznothingmatchesthis" onFinished={() => null} />);

        vi.advanceTimersByTime(200);
        await flushPromisesWithFakeTimers();

        expect(screen.getByText("No results found")).toBeInTheDocument();

        fireEvent.keyDown(document.querySelector(".mx_SpotlightDialog_searchBox input")!, { key: "Enter" });

        expect(document.querySelector("div.mx_SpotlightDialog_filter")).not.toBeInTheDocument();
    });

    it("should not offer the enter shortcut on the no results entry", async () => {
        render(<SpotlightDialog initialText="zzzznothingmatchesthis" onFinished={() => null} />);

        vi.advanceTimersByTime(200);
        await flushPromisesWithFakeTimers();

        const noResults = document.querySelector("#mx_SpotlightDialog_button_noResults")!;
        expect(noResults.querySelector(".mx_SpotlightDialog_enterPrompt")).not.toBeInTheDocument();

        const startChat = document.querySelector("#mx_SpotlightDialog_button_startChat")!;
        expect(startChat.querySelector(".mx_SpotlightDialog_enterPrompt")).toBeInTheDocument();
    });

    it("should expose the no results entry as an unavailable option rather than a button", async () => {
        render(<SpotlightDialog initialText="zzzznothingmatchesthis" onFinished={() => null} />);

        vi.advanceTimersByTime(200);
        await flushPromisesWithFakeTimers();

        const noResults = document.querySelector("#mx_SpotlightDialog_button_noResults")!;
        expect(noResults).toHaveAttribute("aria-disabled", "true");
        expect(noResults).not.toHaveClass("mx_AccessibleButton");

        const startChat = document.querySelector("#mx_SpotlightDialog_button_startChat")!;
        expect(startChat).not.toHaveAttribute("aria-disabled");
        expect(startChat).toHaveClass("mx_AccessibleButton");
    });

    describe("should apply filters supplied via props", () => {
        it("without filter", async () => {
            render(<SpotlightDialog onFinished={() => null} />);

            const filterChip = document.querySelector("div.mx_SpotlightDialog_filter");
            expect(filterChip).not.toBeInTheDocument();
        });

        it("with public room filter", async () => {
            render(<SpotlightDialog initialFilter={Filter.PublicRooms} onFinished={() => null} />);

            // search is debounced
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            const filterChip = document.querySelector("div.mx_SpotlightDialog_filter")!;
            expect(filterChip).toBeInTheDocument();
            expect(filterChip.innerHTML).toContain("Public rooms");

            await waitFor(() => {
                const content = document.querySelector("#mx_SpotlightDialog_content")!;
                const options = content.querySelectorAll("li.mx_SpotlightDialog_option");
                expect(options.length).toBe(1);
                expect(options[0]!.innerHTML).toContain(testPublicRoom.name);
            });
        });

        it("with people filter", async () => {
            const { unmount } = render(
                <SpotlightDialog
                    initialFilter={Filter.People}
                    initialText={testPerson.display_name}
                    onFinished={() => null}
                />,
            );
            // search is debounced
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            const filterChip = document.querySelector("div.mx_SpotlightDialog_filter")!;
            expect(filterChip).toBeInTheDocument();
            expect(filterChip.innerHTML).toContain("People");

            await waitFor(() => {
                const content = document.querySelector("#mx_SpotlightDialog_content")!;
                const options = content.querySelectorAll("li.mx_SpotlightDialog_option");
                expect(options.length).toBeGreaterThanOrEqual(1);
                expect(options[0]!.innerHTML).toContain(testPerson.display_name);
            });
            expect(screen.getByText("Start a group chat")).toBeInTheDocument();

            // The group chat option is not offered when DM creation is hidden
            unmount();
            vi.mocked(shouldShowComponent).mockImplementation((component) => component !== UIComponent.CreateDM);
            render(<SpotlightDialog initialFilter={Filter.People} onFinished={() => null} />);
            expect(screen.queryByText("Start a group chat")).not.toBeInTheDocument();
            vi.mocked(shouldShowComponent).mockReset();
        });
    });

    describe("should apply manually selected filter", () => {
        it("with public rooms", async () => {
            render(<SpotlightDialog onFinished={() => null} />);
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            fireEvent.click(screen.getByText("Public rooms"));
            // search is debounced
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            const filterChip = document.querySelector("div.mx_SpotlightDialog_filter")!;
            expect(filterChip).toBeInTheDocument();
            expect(filterChip.innerHTML).toContain("Public rooms");

            await waitFor(() => {
                const content = document.querySelector("#mx_SpotlightDialog_content")!;
                const options = content.querySelectorAll("li.mx_SpotlightDialog_option");
                expect(options.length).toBe(1);
                expect(options[0]!.innerHTML).toContain(testPublicRoom.name);
            });
        });
        it("with people", async () => {
            render(<SpotlightDialog initialText={testPerson.display_name} onFinished={() => null} />);
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            fireEvent.click(screen.getByText("People"));

            // search is debounced
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            const filterChip = document.querySelector("div.mx_SpotlightDialog_filter")!;
            expect(filterChip).toBeInTheDocument();
            expect(filterChip.innerHTML).toContain("People");

            await waitFor(() => {
                const content = document.querySelector("#mx_SpotlightDialog_content")!;
                const options = content.querySelectorAll("li.mx_SpotlightDialog_option");
                expect(options.length).toBeGreaterThanOrEqual(1);
                expect(options[0]!.innerHTML).toContain(testPerson.display_name);
            });
        });
    });

    describe("should allow clearing filter manually", () => {
        it("with public room filter", async () => {
            render(<SpotlightDialog initialFilter={Filter.PublicRooms} onFinished={() => null} />);
            // search is debounced
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            let filterChip = document.querySelector("div.mx_SpotlightDialog_filter")!;
            expect(filterChip).toBeInTheDocument();
            expect(filterChip.innerHTML).toContain("Public rooms");

            fireEvent.click(filterChip.querySelector("div.mx_SpotlightDialog_filter--close")!);
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            filterChip = document.querySelector("div.mx_SpotlightDialog_filter")!;
            expect(filterChip).not.toBeInTheDocument();
        });

        it("keeps the keyboard selection when a public room search finishes after its filter was cleared", async () => {
            const search = Promise.withResolvers<Awaited<ReturnType<MatrixClient["publicRooms"]>>>();
            vi.mocked(mockedClient.publicRooms).mockReturnValue(search.promise);
            render(<SpotlightDialog initialFilter={Filter.PublicSpaces} onFinished={() => null} />);
            // start the debounced search, which is left running
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();
            expect(mockedClient.publicRooms).toHaveBeenCalled();

            const input = document.querySelector(".mx_SpotlightDialog_searchBox input")!;
            fireEvent.keyDown(input, { key: "Backspace" });
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();
            const firstOption = input.getAttribute("aria-activedescendant");
            fireEvent.keyDown(input, { key: "ArrowDown" });
            const selectedOption = input.getAttribute("aria-activedescendant");
            expect(selectedOption).not.toBe(firstOption);

            await act(async () => {
                search.resolve({ chunk: [testPublicRoom], total_room_count_estimate: 1 });
                await flushPromisesWithFakeTimers();
            });
            // let any change of selection that the results cause happen
            await act(async () => {
                vi.advanceTimersByTime(200);
            });

            expect(input).toHaveAttribute("aria-activedescendant", selectedOption);
        });

        it("keeps a keyboard selection made straight after the filter was cleared", async () => {
            render(<SpotlightDialog initialFilter={Filter.PublicSpaces} onFinished={() => null} />);
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            const input = document.querySelector(".mx_SpotlightDialog_searchBox input")!;
            fireEvent.keyDown(input, { key: "Backspace" });
            // move the selection before the dialog has run its deferred reset of the selection
            const firstOption = input.getAttribute("aria-activedescendant");
            fireEvent.keyDown(input, { key: "ArrowDown" });
            const selectedOption = input.getAttribute("aria-activedescendant");
            expect(selectedOption).not.toBe(firstOption);

            await act(async () => {
                vi.advanceTimersByTime(200);
            });

            expect(input).toHaveAttribute("aria-activedescendant", selectedOption);
        });

        it("with people filter", async () => {
            render(
                <SpotlightDialog
                    initialFilter={Filter.People}
                    initialText={testPerson.display_name}
                    onFinished={() => null}
                />,
            );
            // search is debounced
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            let filterChip = document.querySelector("div.mx_SpotlightDialog_filter");
            expect(filterChip).toBeInTheDocument();
            expect(filterChip!.innerHTML).toContain("People");

            fireEvent.click(filterChip!.querySelector("div.mx_SpotlightDialog_filter--close")!);
            vi.advanceTimersByTime(1);
            await flushPromisesWithFakeTimers();

            filterChip = document.querySelector("div.mx_SpotlightDialog_filter");
            expect(filterChip).not.toBeInTheDocument();
        });
    });

    describe("searching for rooms", () => {
        let options: NodeListOf<Element>;

        beforeAll(async () => {
            render(<SpotlightDialog initialText="test23" onFinished={() => null} />);
            // search is debounced
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            const content = document.querySelector("#mx_SpotlightDialog_content")!;
            options = content.querySelectorAll("li.mx_SpotlightDialog_option");
        });

        it("should find Rooms", () => {
            expect(options).toHaveLength(5);
            expect(options[0]!.innerHTML).toContain(testRoom.name);
        });

        it("should not find LocalRooms", () => {
            expect(options).toHaveLength(5);
            expect(options[0]!.innerHTML).not.toContain(testLocalRoom.name);
        });
    });

    it("should not filter out users sent by the server", async () => {
        vi.mocked(mockedClient.searchUserDirectory).mockResolvedValue({
            results: [
                { user_id: "@user1:server", display_name: "User Alpha", avatar_url: "mxc://1/avatar" },
                { user_id: "@user2:server", display_name: "User Beta", avatar_url: "mxc://2/avatar" },
            ],
            limited: false,
        });

        render(<SpotlightDialog initialFilter={Filter.People} initialText="Alpha" onFinished={() => null} />);
        // search is debounced
        vi.advanceTimersByTime(200);
        await flushPromisesWithFakeTimers();

        await waitFor(() => {
            const content = document.querySelector("#mx_SpotlightDialog_content")!;
            const options = content.querySelectorAll("li.mx_SpotlightDialog_option");
            expect(options.length).toBeGreaterThanOrEqual(2);
            expect(options[0]).toHaveTextContent("User Alpha");
            expect(options[1]).toHaveTextContent("User Beta");
        });
    });

    it("should not filter out users sent by the server even if a local suggestion gets filtered out", async () => {
        const member = new RoomMember(testRoom.roomId, testPerson.user_id);
        member.name = member.rawDisplayName = testPerson.display_name!;
        member.getMxcAvatarUrl = vi.fn().mockReturnValue("mxc://0/avatar");
        vi.mocked(testRoom.getJoinedMembers).mockReturnValue([member]);
        vi.mocked(mockedClient.searchUserDirectory).mockResolvedValue({
            results: [
                { user_id: "@janedoe:matrix.org", display_name: "User Alpha", avatar_url: "mxc://1/avatar" },
                { user_id: "@johndoe:matrix.org", display_name: "User Beta", avatar_url: "mxc://2/avatar" },
            ],
            limited: false,
        });

        render(<SpotlightDialog initialFilter={Filter.People} initialText="Beta" onFinished={() => null} />);
        // search is debounced
        vi.advanceTimersByTime(200);
        await flushPromisesWithFakeTimers();

        await waitFor(() => {
            const content = document.querySelector("#mx_SpotlightDialog_content")!;
            const options = content.querySelectorAll("li.mx_SpotlightDialog_option");
            expect(options.length).toBeGreaterThanOrEqual(2);
            expect(options[0]).toHaveTextContent(testPerson.display_name!);
            expect(options[1]).toHaveTextContent("User Beta");
        });
    });

    it("show non-matching query members with DMs if they are present in the server search results", async () => {
        vi.mocked(mockedClient.searchUserDirectory).mockResolvedValue({
            results: [
                { user_id: testDMUserId, display_name: "Alice Wonder", avatar_url: "mxc://1/avatar" },
                { user_id: "@bob:matrix.org", display_name: "Bob Wonder", avatar_url: "mxc://2/avatar" },
            ],
            limited: false,
        });
        render(
            <SpotlightDialog initialFilter={Filter.People} initialText="Something Wonder" onFinished={() => null} />,
        );
        // search is debounced
        vi.advanceTimersByTime(200);
        await flushPromisesWithFakeTimers();

        await waitFor(() => {
            const content = document.querySelector("#mx_SpotlightDialog_content")!;
            const options = content.querySelectorAll("li.mx_SpotlightDialog_option");
            expect(options.length).toBeGreaterThanOrEqual(2);
            expect(options[0]).toHaveTextContent(testDMUserId);
            expect(options[1]).toHaveTextContent("Bob Wonder");
        });
    });

    it("don't sort the order of users sent by the server", async () => {
        const serverList = [
            { user_id: "@user2:server", display_name: "User Beta", avatar_url: "mxc://2/avatar" },
            { user_id: "@user1:server", display_name: "User Alpha", avatar_url: "mxc://1/avatar" },
        ];
        vi.mocked(mockedClient.searchUserDirectory).mockResolvedValue({
            results: serverList,
            limited: false,
        });

        render(<SpotlightDialog initialFilter={Filter.People} initialText="User" onFinished={() => null} />);
        // search is debounced
        vi.advanceTimersByTime(200);
        await flushPromisesWithFakeTimers();

        await waitFor(() => {
            const content = document.querySelector("#mx_SpotlightDialog_content")!;
            const options = content.querySelectorAll("li.mx_SpotlightDialog_option");
            expect(options.length).toBeGreaterThanOrEqual(2);
            expect(options[0]).toHaveTextContent("User Beta");
            expect(options[1]).toHaveTextContent("User Alpha");
        });
    });

    it("should start a DM when clicking a person", async () => {
        render(
            <SpotlightDialog
                initialFilter={Filter.People}
                initialText={testPerson.display_name}
                onFinished={() => null}
            />,
        );

        vi.advanceTimersByTime(200);
        await flushPromisesWithFakeTimers();

        let options: NodeListOf<Element> | undefined;
        await waitFor(() => {
            options = document.querySelectorAll("li.mx_SpotlightDialog_option");
            expect(options.length).toBeGreaterThanOrEqual(1);
            expect(options[0]!.innerHTML).toContain(testPerson.display_name);
        });

        fireEvent.click(options![0]!);
        expect(startDmOnFirstMessage).toHaveBeenCalledWith(mockedClient, [new DirectoryMember(testPerson)]);
    });

    it("should pass via of the server being explored when joining room from directory", async () => {
        SdkConfig.put({
            room_directory: {
                servers: ["example.tld"],
            },
        });
        localStorage.setItem("mx_last_room_directory_server", "example.tld");

        render(<SpotlightDialog initialFilter={Filter.PublicRooms} onFinished={() => null} />);

        vi.advanceTimersByTime(200);
        await flushPromisesWithFakeTimers();

        let options: NodeListOf<Element> | undefined;
        await waitFor(() => {
            const content = document.querySelector("#mx_SpotlightDialog_content")!;
            options = content.querySelectorAll("li.mx_SpotlightDialog_option");
            expect(options.length).toBe(1);
            expect(options[0]!.innerHTML).toContain(testPublicRoom.name);
        });

        vi.mocked(defaultDispatcher.dispatch).mockClear();

        fireEvent.click(options![0]!.querySelector("[role='button']")!);
        expect(defaultDispatcher.dispatch).toHaveBeenCalledTimes(1);
        expect(defaultDispatcher.dispatch).toHaveBeenCalledWith(
            expect.objectContaining({
                action: "view_room",
                room_id: testPublicRoom.room_id,
                via_servers: ["example.tld"],
            }),
        );
    });

    describe("nsfw public rooms filter", () => {
        const nsfwNameRoom: IPublicRoomsChunkRoom = {
            room_id: "@room1:matrix.org",
            name: "Room 1 [NSFW]",
            topic: undefined,
            world_readable: false,
            num_joined_members: 1,
            guest_can_join: false,
        };

        const nsfwTopicRoom: IPublicRoomsChunkRoom = {
            room_id: "@room2:matrix.org",
            name: "Room 2",
            topic: "A room with a topic that includes nsfw",
            world_readable: false,
            num_joined_members: 1,
            guest_can_join: false,
        };

        const potatoRoom: IPublicRoomsChunkRoom = {
            room_id: "@room3:matrix.org",
            name: "Potato Room 3",
            topic: "Room where we discuss potatoes",
            world_readable: false,
            num_joined_members: 1,
            guest_can_join: false,
        };

        beforeEach(async () => {
            mockedClient = mockClient({ rooms: [nsfwNameRoom, nsfwTopicRoom, potatoRoom], users: [testPerson] });
            await SettingsStore.setValue("SpotlightSearch.showNsfwPublicRooms", null, SettingLevel.DEVICE, false);
        });

        it("does not display rooms with nsfw keywords in results when showNsfwPublicRooms is falsy", async () => {
            render(<SpotlightDialog initialFilter={Filter.PublicRooms} onFinished={() => null} />);

            // search is debounced
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            await waitFor(() => {
                expect(screen.getByText(potatoRoom.name!)).toBeInTheDocument();
                expect(screen.queryByText(nsfwTopicRoom.name!)).not.toBeInTheDocument();
                expect(screen.queryByText(nsfwNameRoom.name!)).not.toBeInTheDocument();
            });
        });

        it("displays rooms with nsfw keywords in results when showNsfwPublicRooms is truthy", async () => {
            await SettingsStore.setValue("SpotlightSearch.showNsfwPublicRooms", null, SettingLevel.DEVICE, true);
            render(<SpotlightDialog initialFilter={Filter.PublicRooms} onFinished={() => null} />);

            // search is debounced
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            await waitFor(() => {
                expect(screen.getByText(nsfwTopicRoom.name!)).toBeInTheDocument();
                expect(screen.getByText(nsfwNameRoom.name!)).toBeInTheDocument();
                expect(screen.getByText(potatoRoom.name!)).toBeInTheDocument();
            });
        });
    });

    it("should show error if /publicRooms API failed", async () => {
        vi.mocked(mockedClient.publicRooms).mockRejectedValue(new ConnectionError("Failed to fetch"));
        render(<SpotlightDialog initialFilter={Filter.PublicRooms} onFinished={() => null} />);

        vi.advanceTimersByTime(200);
        await flushPromisesWithFakeTimers();

        await waitFor(() => expect(screen.getByText("Failed to query public rooms")).toBeInTheDocument());
    });

    describe("knock rooms", () => {
        const knockRoom: IPublicRoomsChunkRoom = {
            guest_can_join: false,
            join_rule: JoinRule.Knock,
            num_joined_members: 0,
            room_id: "some-room-id",
            world_readable: false,
        };

        const viewRoomParams = {
            action: Action.ViewRoom,
            metricsTrigger: "WebUnifiedSearch",
            metricsViaKeyboard: false,
            room_alias: undefined,
            room_id: knockRoom.room_id,
            should_peek: false,
            via_servers: ["example.tld"],
        };

        beforeEach(() => (mockedClient = mockClient({ rooms: [knockRoom] })));

        describe("when disabling feature", () => {
            beforeEach(async () => {
                await SettingsStore.setValue("feature_ask_to_join", null, SettingLevel.DEVICE, false);

                render(<SpotlightDialog initialFilter={Filter.PublicRooms} onFinished={() => {}} />);

                // search is debounced
                vi.advanceTimersByTime(200);
                await flushPromisesWithFakeTimers();

                fireEvent.click(await screen.findByRole("button", { name: "View" }));
            });

            it("should not skip to auto join", async () => {
                expect(defaultDispatcher.dispatch).toHaveBeenCalledWith({ ...viewRoomParams, auto_join: true });
            });

            it("should not prompt ask to join", async () => {
                expect(defaultDispatcher.dispatch).not.toHaveBeenCalledWith({ action: Action.PromptAskToJoin });
            });
        });

        describe("when enabling feature", () => {
            beforeEach(async () => {
                await SettingsStore.setValue("feature_ask_to_join", null, SettingLevel.DEVICE, true);
                vi.spyOn(mockedClient, "getRoom").mockReturnValue(null);

                render(<SpotlightDialog initialFilter={Filter.PublicRooms} onFinished={() => {}} />);

                await waitFor(() => expect(screen.getByRole("button", { name: "Ask to join" })).toBeInTheDocument());
                fireEvent.click(screen.getByRole("button", { name: "Ask to join" }));
            });

            it("should skip to auto join", async () => {
                expect(defaultDispatcher.dispatch).toHaveBeenCalledWith({ ...viewRoomParams, auto_join: false });
            });

            it("should prompt ask to join", async () => {
                expect(defaultDispatcher.dispatch).toHaveBeenCalledWith({ action: Action.PromptAskToJoin });
            });
        });
    });

    it("should allow jumping into message search", async () => {
        const onFinished = vi.fn();
        render(<SpotlightDialog initialText="search term" onFinished={onFinished} />);
        vi.advanceTimersByTime(200);
        await flushPromisesWithFakeTimers();

        fireEvent.click(screen.getByText("Messages"));

        expect(defaultDispatcher.dispatch).toHaveBeenCalledWith(
            expect.objectContaining({
                action: Action.FocusMessageSearch,
                initialText: "search term",
            }),
        );
    });

    describe("paging through options", () => {
        async function renderDialog(initialText?: string, initialFilter?: Filter) {
            vi.mocked(mockedClient.isVersionSupported).mockResolvedValue(true);
            const onKeyDown = vi.fn();
            render(
                <div onKeyDown={onKeyDown}>
                    <SpotlightDialog initialText={initialText} initialFilter={initialFilter} onFinished={() => null} />
                </div>,
            );
            await act(async () => {
                vi.advanceTimersByTime(200);
                await flushPromisesWithFakeTimers();
            });
            return {
                input: screen.getByRole("textbox", { name: "Search" }),
                listbox: screen.getByRole("listbox"),
                onKeyDown,
            };
        }

        function mockLayout(
            listbox: HTMLElement,
            rows: Array<[option: HTMLElement, top: number, height: number]>,
            scrollHeight = 330,
        ): void {
            Object.defineProperties(listbox, {
                clientHeight: { value: 100 },
                clientTop: { value: 2 },
                scrollHeight: { value: scrollHeight },
            });
            vi.spyOn(listbox, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 20, 300, 102));
            for (const [option, top, height] of rows) {
                vi.spyOn(option, "getBoundingClientRect").mockImplementation(
                    () => new DOMRect(0, 22 + top - listbox.scrollTop, 300, height),
                );
            }
        }

        function expectSelection(input: HTMLElement, option: HTMLElement): void {
            expect(input).toHaveFocus();
            expect(input).toHaveAttribute("aria-activedescendant", option.id);
            expect(option).toHaveAttribute("aria-selected", "true");
        }

        it("moves a full viewport across sections in either direction and keeps focus in the search box", async () => {
            const { input, listbox, onKeyDown } = await renderDialog("test23");
            const [room, publicSpaces, publicRooms, people, messages] = within(listbox).getAllByRole("option");
            // The results and search shortcuts have different row heights and a gap for the section heading.
            mockLayout(listbox, [
                [room, 36, 36],
                [publicSpaces, 104, 25],
                [publicRooms, 151, 29],
                [people, 196, 66],
                [messages, 285, 35],
            ]);
            listbox.scrollTop = 12;
            expectSelection(input, room);

            const scrollIntoView = vi.spyOn(publicRooms, "scrollIntoView");
            expect(fireEvent.keyDown(input, { key: "PageDown" })).toBe(false);
            expect(listbox.scrollTop).toBe(112);
            expectSelection(input, publicRooms);
            expect(listbox).toHaveAttribute("aria-activedescendant", publicRooms.id);
            expect(room).toHaveAttribute("aria-selected", "false");
            expect(scrollIntoView).not.toHaveBeenCalled();

            expect(fireEvent.keyDown(input, { key: "PageUp" })).toBe(false);
            expect(listbox.scrollTop).toBe(12);
            expectSelection(input, room);
            expect(onKeyDown).not.toHaveBeenCalled();
        });

        it.each([10, 0])("selects the first option when paging up from scrollTop %i", async (scrollTop) => {
            const { input, listbox } = await renderDialog();
            const [first, second] = within(listbox).getAllByRole("option");
            mockLayout(listbox, [
                [first, 12, 30],
                [second, 48, 30],
            ]);
            listbox.scrollTop = scrollTop;
            fireEvent.focus(second);
            expectSelection(input, second);

            fireEvent.keyDown(input, { key: "PageUp" });

            expect(listbox.scrollTop).toBe(0);
            expectSelection(input, first);
        });

        it.each([140, 150])("selects the last option when paging down from scrollTop %i", async (scrollTop) => {
            const { input, listbox } = await renderDialog();
            const options = within(listbox).getAllByRole("option");
            const [penultimate, last] = options.slice(-2);
            mockLayout(
                listbox,
                [
                    [penultimate, 155, 30],
                    [last, 200, 30],
                ],
                250,
            );
            listbox.scrollTop = scrollTop;
            fireEvent.focus(penultimate);
            expectSelection(input, penultimate);

            fireEvent.keyDown(input, { key: "PageDown" });

            expect(listbox.scrollTop).toBe(150);
            expectSelection(input, last);
        });

        it("uses the first recently viewed tile unless another tile is already selected", async () => {
            const breadcrumbs = vi.spyOn(BreadcrumbsStore.instance, "rooms", "get").mockReturnValue([testRoom, testDM]);
            try {
                const { input, listbox } = await renderDialog();
                const [firstTile, secondTile] = within(
                    screen.getByRole("group", { name: "Recently viewed" }),
                ).getAllByRole("option");
                const shortcut = within(listbox).getByRole("option", { name: "Public spaces" });
                mockLayout(listbox, [
                    [firstTile, 100, 58],
                    [secondTile, 100, 58],
                    [shortcut, 160, 30],
                ]);
                listbox.scrollTop = 130;
                fireEvent.focus(shortcut);

                fireEvent.keyDown(input, { key: "PageUp" });

                expect(listbox.scrollTop).toBe(30);
                expectSelection(input, firstTile);
                expect(secondTile).toHaveAttribute("aria-selected", "false");

                listbox.scrollTop = 130;
                fireEvent.focus(secondTile);
                fireEvent.keyDown(input, { key: "PageUp" });

                expect(listbox.scrollTop).toBe(30);
                expectSelection(input, secondTile);
            } finally {
                breadcrumbs.mockRestore();
            }
        });

        it("skips a disabled option even when it is closest to the target position", async () => {
            const { input, listbox } = await renderDialog("zzzznothingmatchesthis");
            const [disabled, publicSpaces, publicRooms] = within(listbox).getAllByRole("option");
            expect(disabled).toHaveAttribute("aria-disabled", "true");
            mockLayout(listbox, [
                [disabled, 50, 35],
                [publicSpaces, 95, 25],
                [publicRooms, 145, 30],
            ]);
            listbox.scrollTop = 110;
            fireEvent.focus(publicRooms);

            fireEvent.keyDown(input, { key: "PageUp" });

            expect(listbox.scrollTop).toBe(10);
            expectSelection(input, publicSpaces);
        });

        it("keeps selection when the only rendered option is disabled", async () => {
            const { input, listbox } = await renderDialog("zzzznothingmatchesthis");
            const noResults = within(listbox).getByRole("option", { name: "No results found" });
            mockLayout(listbox, [[noResults, 20, 25]]);
            expectSelection(input, noResults);

            expect(fireEvent.keyDown(input, { key: "PageDown" })).toBe(false);

            expect(listbox.scrollTop).toBe(100);
            expectSelection(input, noResults);
        });

        it("consumes the page key when no options are registered", async () => {
            vi.mocked(mockedClient.publicRooms).mockResolvedValue({ chunk: [] });
            const { input, listbox } = await renderDialog(undefined, Filter.PublicRooms);
            expect(within(listbox).queryAllByRole("option")).toHaveLength(0);
            mockLayout(listbox, [], 100);

            expect(fireEvent.keyDown(input, { key: "PageDown" })).toBe(false);

            expect(listbox.scrollTop).toBe(0);
            expect(input).toHaveFocus();
            expect(input).not.toHaveAttribute("aria-activedescendant");
        });

        it.each(["ctrlKey", "altKey", "metaKey", "shiftKey"])("ignores paging with %s held", async (modifier) => {
            const { input, listbox, onKeyDown } = await renderDialog();
            const [first, second] = within(listbox).getAllByRole("option");
            mockLayout(listbox, [
                [first, 15, 30],
                [second, 215, 30],
            ]);
            listbox.scrollTop = 100;

            const key = modifier === "ctrlKey" ? "PageUp" : "PageDown";
            expect(fireEvent.keyDown(input, { key, [modifier]: true })).toBe(true);

            expect(listbox.scrollTop).toBe(100);
            expectSelection(input, first);
            expect(onKeyDown).toHaveBeenCalledOnce();
        });

        it("keeps the selection made by PageDown when search results arrive", async () => {
            const search = Promise.withResolvers<Awaited<ReturnType<MatrixClient["publicRooms"]>>>();
            vi.mocked(mockedClient.publicRooms).mockReturnValue(search.promise);
            const { input, listbox } = await renderDialog("room", Filter.PublicRooms);
            expect(mockedClient.publicRooms).toHaveBeenCalled();
            const options = within(listbox).getAllByRole("option");
            const last = options.at(-1)!;
            mockLayout(listbox, [[last, 145, 30]], 180);
            expect(input).not.toHaveAttribute("aria-activedescendant", last.id);

            fireEvent.keyDown(input, { key: "PageDown" });
            expectSelection(input, last);

            await act(async () => {
                search.resolve({ chunk: [testPublicRoom], total_room_count_estimate: 1 });
                await flushPromisesWithFakeTimers();
            });
            await act(async () => vi.advanceTimersByTime(200));

            expect(within(listbox).getByRole("option", { name: /Room #247/ })).toBeInTheDocument();
            expectSelection(input, last);
        });
    });

    describe("keyboard prompt filter and query checks", () => {
        it("should show left and right arrow keys in keyboard hint when filter is null and no query", async () => {
            render(<SpotlightDialog onFinished={() => null} />);
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            const keyboardPrompt = document.querySelector("#mx_SpotlightDialog_keyboardPrompt");
            expect(keyboardPrompt).toBeInTheDocument();
            expect(keyboardPrompt?.textContent).toContain("←");
            expect(keyboardPrompt?.textContent).toContain("→");
        });

        it("should not show left and right arrow keys in keyboard hint when filter is set", async () => {
            render(<SpotlightDialog initialFilter={Filter.People} onFinished={() => null} />);
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            const keyboardPrompt = document.querySelector("#mx_SpotlightDialog_keyboardPrompt");
            expect(keyboardPrompt).toBeInTheDocument();
            expect(keyboardPrompt?.textContent).not.toContain("←");
            expect(keyboardPrompt?.textContent).not.toContain("→");
        });

        it("should not show left and right arrow keys in keyboard hint when query is present", async () => {
            render(<SpotlightDialog initialText="test query" onFinished={() => null} />);
            vi.advanceTimersByTime(200);
            await flushPromisesWithFakeTimers();

            const keyboardPrompt = document.querySelector("#mx_SpotlightDialog_keyboardPrompt");
            expect(keyboardPrompt).toBeInTheDocument();
            expect(keyboardPrompt?.textContent).not.toContain("←");
            expect(keyboardPrompt?.textContent).not.toContain("→");
        });
    });

    describe("metaspaces", () => {
        beforeEach(() => {
            vi.spyOn(SDKContextClass.instance.spaceStore, "enabledMetaSpaces", "get").mockReturnValue([
                MetaSpace.Home,
                MetaSpace.Orphans,
            ]);
            vi.spyOn(mockedClient, "isVersionSupported").mockImplementation(() => new Promise(() => {}));
        });

        it("should show Home metaspace", async () => {
            const onFinished = vi.fn();
            const { asFragment, container } = render(
                <SpotlightDialog initialText={MetaSpace.Home.split("-")[0]} onFinished={onFinished} />,
            );
            await waitFor(() =>
                expect(container.querySelector(".mx_SpotlightDialog_metaspaceResult")).toBeInTheDocument(),
            );
            expect(asFragment()).toMatchSnapshot();
        });
    });
});
